// Bag Calls: fully collateralised, physically settled options on any SPL token.
//
// CALL: the writer locks N tokens. The holder may pay STRIKE SOL and take the tokens.
// PUT:  the writer locks STRIKE SOL. The holder may deliver N tokens and take the SOL.
//
// The holder pays the PREMIUM in SOL to buy the option. Exercise is allowed any time
// up to EXPIRY. After expiry, or any time before it is bought, the writer reclaims
// the collateral.
//
// No price is read onchain anywhere. Settlement is the holder choosing to deliver,
// so this works for tokens no oracle covers, and nobody can be liquidated.

use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token_interface::{
    self, CloseAccount, Mint, TokenAccount, TokenInterface, TransferChecked,
};

declare_id!("8rtw1y75MLHSxLpBwiw7oW3c9CUsrEUeuA8jrQYpDngx");

pub const MAX_FEE_BPS: u16 = 500; // 5% hard cap, the admin can never set more
pub const MAX_TENOR_SECS: i64 = 90 * 86_400;

#[program]
pub mod bag_calls {
    use super::*;

    pub fn init_config(ctx: Context<InitConfig>, fee_bps: u16) -> Result<()> {
        require!(fee_bps <= MAX_FEE_BPS, BagError::FeeTooHigh);
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.treasury = ctx.accounts.treasury.key();
        c.fee_bps = fee_bps;
        c.bump = ctx.bumps.config;
        Ok(())
    }

    pub fn set_config(ctx: Context<SetConfig>, fee_bps: u16, treasury: Pubkey) -> Result<()> {
        require!(fee_bps <= MAX_FEE_BPS, BagError::FeeTooHigh);
        let c = &mut ctx.accounts.config;
        c.fee_bps = fee_bps;
        c.treasury = treasury;
        Ok(())
    }

    // Writes a call: locks `amount` tokens in the vault.
    pub fn write_call(ctx: Context<WriteCall>, args: WriteArgs) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        args.validate(now)?;
        let key = ctx.accounts.opt.key();
        fill(&mut ctx.accounts.opt, OptKind::Call, ctx.accounts.writer.key(), ctx.accounts.mint.key(), &args, now, ctx.bumps.opt);

        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.writer_ata.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.writer.to_account_info(),
                },
            ),
            args.amount,
            ctx.accounts.mint.decimals,
        )?;
        // record what actually arrived, so transfer-fee tokens are accounted for honestly
        ctx.accounts.vault.reload()?;
        ctx.accounts.opt.amount = ctx.accounts.vault.amount;
        emit!(OptWritten { opt: key, kind: OptKind::Call, writer: ctx.accounts.writer.key(), mint: ctx.accounts.mint.key(), amount: ctx.accounts.opt.amount, strike_lamports: args.strike_lamports, premium_lamports: args.premium_lamports, expiry: args.expiry });
        Ok(())
    }

    // Writes a put: locks `strike_lamports` SOL inside the option account itself.
    pub fn write_put(ctx: Context<WritePut>, args: WriteArgs) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        args.validate(now)?;
        let key = ctx.accounts.opt.key();
        fill(&mut ctx.accounts.opt, OptKind::Put, ctx.accounts.writer.key(), ctx.accounts.mint.key(), &args, now, ctx.bumps.opt);

        system_program::transfer(
            CpiContext::new(
                System::id(),
                system_program::Transfer {
                    from: ctx.accounts.writer.to_account_info(),
                    to: ctx.accounts.opt.to_account_info(),
                },
            ),
            args.strike_lamports,
        )?;
        emit!(OptWritten { opt: key, kind: OptKind::Put, writer: ctx.accounts.writer.key(), mint: ctx.accounts.mint.key(), amount: args.amount, strike_lamports: args.strike_lamports, premium_lamports: args.premium_lamports, expiry: args.expiry });
        Ok(())
    }

    // Writer or the writer's chosen pricer reprices an unsold option. Never below the writer's floor.
    pub fn update_premium(ctx: Context<UpdatePremium>, premium_lamports: u64, offer_deadline: i64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let opt = &mut ctx.accounts.opt;
        let signer = ctx.accounts.authority.key();
        require!(signer == opt.writer || (opt.pricer != Pubkey::default() && signer == opt.pricer), BagError::NotPricer);
        require!(opt.state == OptState::Listed, BagError::NotListed);
        require!(premium_lamports >= opt.premium_floor_lamports, BagError::BelowFloor);
        require!(offer_deadline > now && offer_deadline <= opt.expiry, BagError::BadDeadline);
        opt.premium_lamports = premium_lamports;
        opt.offer_deadline = offer_deadline;
        emit!(PremiumUpdated { opt: opt.key(), premium_lamports, offer_deadline });
        Ok(())
    }

    pub fn buy(ctx: Context<Buy>, max_premium_lamports: u64) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let opt = &mut ctx.accounts.opt;
        require!(opt.state == OptState::Listed, BagError::NotListed);
        require!(now < opt.expiry, BagError::Expired);
        require!(now <= opt.offer_deadline, BagError::OfferExpired);
        require_keys_neq!(ctx.accounts.buyer.key(), opt.writer, BagError::SelfTrade);
        // the writer or pricer cannot raise the price under a buyer: the buyer names a ceiling
        require!(opt.premium_lamports <= max_premium_lamports, BagError::PremiumChanged);

        let fee = (opt.premium_lamports as u128 * ctx.accounts.config.fee_bps as u128 / 10_000) as u64;
        let to_writer = opt.premium_lamports - fee;
        pay(&ctx.accounts.system_program, &ctx.accounts.buyer, &ctx.accounts.writer.to_account_info(), to_writer)?;
        if fee > 0 {
            pay(&ctx.accounts.system_program, &ctx.accounts.buyer, &ctx.accounts.treasury.to_account_info(), fee)?;
        }
        opt.holder = ctx.accounts.buyer.key();
        opt.state = OptState::Sold;
        emit!(OptBought { opt: opt.key(), holder: opt.holder, premium_lamports: opt.premium_lamports, fee_lamports: fee });
        Ok(())
    }

    // Lets a holder sell or gift their option before expiry.
    pub fn transfer_holder(ctx: Context<TransferHolder>, new_holder: Pubkey) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let opt = &mut ctx.accounts.opt;
        require!(opt.state == OptState::Sold, BagError::NotSold);
        require!(now <= opt.expiry, BagError::Expired);
        require_keys_neq!(new_holder, Pubkey::default(), BagError::WrongHolder);
        let from = opt.holder;
        opt.holder = new_holder;
        emit!(HolderTransferred { opt: opt.key(), from, to: new_holder });
        Ok(())
    }

    // Call holder pays the strike, receives the tokens.
    pub fn exercise_call(ctx: Context<ExerciseCall>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let opt = &ctx.accounts.opt;
        require!(opt.kind == OptKind::Call, BagError::WrongKind);
        require!(opt.state == OptState::Sold, BagError::NotSold);
        require!(now <= opt.expiry, BagError::Expired);

        pay(&ctx.accounts.system_program, &ctx.accounts.holder, &ctx.accounts.writer.to_account_info(), opt.strike_lamports)?;
        release_vault(opt, &ctx.accounts.vault, &ctx.accounts.holder_ata, &ctx.accounts.mint, &ctx.accounts.writer.to_account_info(), &ctx.accounts.token_program)?;
        emit!(OptExercised { opt: opt.key(), holder: opt.holder });
        Ok(()) // `close = writer` returns the option account's rent to the writer
    }

    // Put holder delivers the tokens, receives the strike SOL locked in the option account.
    pub fn exercise_put(ctx: Context<ExercisePut>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let opt = &ctx.accounts.opt;
        require!(opt.kind == OptKind::Put, BagError::WrongKind);
        require!(opt.state == OptState::Sold, BagError::NotSold);
        require!(now <= opt.expiry, BagError::Expired);

        token_interface::transfer_checked(
            CpiContext::new(
                ctx.accounts.token_program.key(),
                TransferChecked {
                    from: ctx.accounts.holder_ata.to_account_info(),
                    mint: ctx.accounts.mint.to_account_info(),
                    to: ctx.accounts.writer_ata.to_account_info(),
                    authority: ctx.accounts.holder.to_account_info(),
                },
            ),
            opt.amount,
            ctx.accounts.mint.decimals,
        )?;
        // the strike sits in the option account above its rent; the program owns the account so it can move lamports directly
        move_lamports(&ctx.accounts.opt.to_account_info(), &ctx.accounts.holder.to_account_info(), opt.strike_lamports)?;
        emit!(OptExercised { opt: opt.key(), holder: opt.holder });
        Ok(()) // `close = writer` returns the rent to the writer
    }

    // Writer takes a call's tokens back: any time while unsold, or after expiry if unexercised.
    pub fn reclaim_call(ctx: Context<ReclaimCall>) -> Result<()> {
        let opt = &ctx.accounts.opt;
        require!(opt.kind == OptKind::Call, BagError::WrongKind);
        require!(opt.reclaimable(Clock::get()?.unix_timestamp), BagError::StillLive);
        release_vault(opt, &ctx.accounts.vault, &ctx.accounts.writer_ata, &ctx.accounts.mint, &ctx.accounts.writer.to_account_info(), &ctx.accounts.token_program)?;
        emit!(OptReclaimed { opt: opt.key() });
        Ok(())
    }

    // Writer takes a put's SOL back. `close = writer` returns strike plus rent in one move.
    pub fn reclaim_put(ctx: Context<ReclaimPut>) -> Result<()> {
        let opt = &ctx.accounts.opt;
        require!(opt.kind == OptKind::Put, BagError::WrongKind);
        require!(opt.reclaimable(Clock::get()?.unix_timestamp), BagError::StillLive);
        emit!(OptReclaimed { opt: opt.key() });
        Ok(())
    }
}

// ---------- helpers ----------

fn fill(opt: &mut Account<Opt>, kind: OptKind, writer: Pubkey, mint: Pubkey, a: &WriteArgs, now: i64, bump: u8) {
    opt.kind = kind;
    opt.writer = writer;
    opt.holder = Pubkey::default();
    opt.mint = mint;
    opt.nonce = a.nonce;
    opt.amount = a.amount;
    opt.strike_lamports = a.strike_lamports;
    opt.premium_lamports = a.premium_lamports;
    opt.premium_floor_lamports = a.premium_floor_lamports;
    opt.pricer = a.pricer;
    opt.offer_deadline = a.offer_deadline;
    opt.expiry = a.expiry;
    opt.created_at = now;
    opt.state = OptState::Listed;
    opt.bump = bump;
}

fn pay<'info>(sys: &Program<'info, System>, from: &Signer<'info>, to: &AccountInfo<'info>, lamports: u64) -> Result<()> {
    system_program::transfer(
        CpiContext::new(sys.key(), system_program::Transfer { from: from.to_account_info(), to: to.clone() }),
        lamports,
    )
}

fn move_lamports(from: &AccountInfo, to: &AccountInfo, lamports: u64) -> Result<()> {
    **from.try_borrow_mut_lamports()? = from.lamports().checked_sub(lamports).ok_or(BagError::Math)?;
    **to.try_borrow_mut_lamports()? = to.lamports().checked_add(lamports).ok_or(BagError::Math)?;
    Ok(())
}

// Moves the vault's whole balance to `to`, then closes the vault and sends its rent to the writer.
fn release_vault<'info>(
    opt: &Account<'info, Opt>,
    vault: &InterfaceAccount<'info, TokenAccount>,
    to: &InterfaceAccount<'info, TokenAccount>,
    mint: &InterfaceAccount<'info, Mint>,
    writer: &AccountInfo<'info>,
    token_program: &Interface<'info, TokenInterface>,
) -> Result<()> {
    let nonce = opt.nonce.to_le_bytes();
    let seeds: &[&[u8]] = &[b"opt", opt.writer.as_ref(), opt.mint.as_ref(), &nonce, &[opt.bump]];
    let signer = &[seeds];
    token_interface::transfer_checked(
        CpiContext::new_with_signer(
            token_program.key(),
            TransferChecked { from: vault.to_account_info(), mint: mint.to_account_info(), to: to.to_account_info(), authority: opt.to_account_info() },
            signer,
        ),
        vault.amount,
        mint.decimals,
    )?;
    token_interface::close_account(CpiContext::new_with_signer(
        token_program.key(),
        CloseAccount { account: vault.to_account_info(), destination: writer.clone(), authority: opt.to_account_info() },
        signer,
    ))
}

// ---------- state ----------

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub treasury: Pubkey,
    pub fee_bps: u16,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Opt {
    pub kind: OptKind,
    pub writer: Pubkey,
    pub holder: Pubkey,
    pub mint: Pubkey,
    pub nonce: u64,
    pub amount: u64,
    pub strike_lamports: u64,
    pub premium_lamports: u64,
    pub premium_floor_lamports: u64,
    pub pricer: Pubkey,
    pub offer_deadline: i64,
    pub expiry: i64,
    pub created_at: i64,
    pub state: OptState,
    pub bump: u8,
}

impl Opt {
    fn reclaimable(&self, now: i64) -> bool {
        match self.state {
            OptState::Listed => true,
            OptState::Sold => now > self.expiry,
        }
    }
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum OptKind { Call, Put }

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, PartialEq, Eq, InitSpace, Debug)]
pub enum OptState { Listed, Sold }

#[derive(AnchorSerialize, AnchorDeserialize, Clone)]
pub struct WriteArgs {
    pub nonce: u64,
    pub amount: u64,
    pub strike_lamports: u64,
    pub premium_lamports: u64,
    pub premium_floor_lamports: u64,
    pub pricer: Pubkey, // Pubkey::default() = no auto pricing
    pub offer_deadline: i64,
    pub expiry: i64,
}

impl WriteArgs {
    fn validate(&self, now: i64) -> Result<()> {
        require!(self.amount > 0, BagError::ZeroAmount);
        require!(self.strike_lamports > 0, BagError::ZeroStrike);
        require!(self.expiry > now, BagError::ExpiryInPast);
        require!(self.expiry <= now + MAX_TENOR_SECS, BagError::ExpiryTooFar);
        require!(self.offer_deadline > now && self.offer_deadline <= self.expiry, BagError::BadDeadline);
        require!(self.premium_lamports >= self.premium_floor_lamports, BagError::BelowFloor);
        Ok(())
    }
}

// ---------- accounts ----------

#[derive(Accounts)]
pub struct InitConfig<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    /// CHECK: any account can receive fees
    pub treasury: UncheckedAccount<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [b"config"], bump)]
    pub config: Account<'info, Config>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct SetConfig<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [b"config"], bump = config.bump, has_one = admin)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
#[instruction(args: WriteArgs)]
pub struct WriteCall<'info> {
    #[account(mut)]
    pub writer: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = writer, associated_token::token_program = token_program)]
    pub writer_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(init, payer = writer, space = 8 + Opt::INIT_SPACE,
        seeds = [b"opt", writer.key().as_ref(), mint.key().as_ref(), &args.nonce.to_le_bytes()], bump)]
    pub opt: Account<'info, Opt>,
    #[account(init, payer = writer, associated_token::mint = mint, associated_token::authority = opt, associated_token::token_program = token_program)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(args: WriteArgs)]
pub struct WritePut<'info> {
    #[account(mut)]
    pub writer: Signer<'info>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(init, payer = writer, space = 8 + Opt::INIT_SPACE,
        seeds = [b"opt", writer.key().as_ref(), mint.key().as_ref(), &args.nonce.to_le_bytes()], bump)]
    pub opt: Account<'info, Opt>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct UpdatePremium<'info> {
    pub authority: Signer<'info>,
    #[account(mut)]
    pub opt: Account<'info, Opt>,
}

#[derive(Accounts)]
pub struct Buy<'info> {
    #[account(mut)]
    pub buyer: Signer<'info>,
    /// CHECK: receives the premium; must be the option's writer
    #[account(mut, address = opt.writer @ BagError::WrongWriter)]
    pub writer: UncheckedAccount<'info>,
    #[account(seeds = [b"config"], bump = config.bump)]
    pub config: Account<'info, Config>,
    /// CHECK: receives the fee; must be the configured treasury
    #[account(mut, address = config.treasury @ BagError::WrongTreasury)]
    pub treasury: UncheckedAccount<'info>,
    #[account(mut)]
    pub opt: Account<'info, Opt>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct TransferHolder<'info> {
    pub holder: Signer<'info>,
    #[account(mut, has_one = holder @ BagError::WrongHolder)]
    pub opt: Account<'info, Opt>,
}

#[derive(Accounts)]
pub struct ExerciseCall<'info> {
    #[account(mut)]
    pub holder: Signer<'info>,
    /// CHECK: receives the strike and the rent; must be the option's writer
    #[account(mut, address = opt.writer @ BagError::WrongWriter)]
    pub writer: UncheckedAccount<'info>,
    #[account(mut, close = writer, has_one = holder @ BagError::WrongHolder, has_one = mint,
        seeds = [b"opt", opt.writer.as_ref(), opt.mint.as_ref(), &opt.nonce.to_le_bytes()], bump = opt.bump)]
    pub opt: Account<'info, Opt>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = opt, associated_token::token_program = token_program)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(init_if_needed, payer = holder, associated_token::mint = mint, associated_token::authority = holder, associated_token::token_program = token_program)]
    pub holder_ata: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExercisePut<'info> {
    #[account(mut)]
    pub holder: Signer<'info>,
    /// CHECK: receives the tokens and the rent; must be the option's writer
    #[account(mut, address = opt.writer @ BagError::WrongWriter)]
    pub writer: UncheckedAccount<'info>,
    #[account(mut, close = writer, has_one = holder @ BagError::WrongHolder, has_one = mint,
        seeds = [b"opt", opt.writer.as_ref(), opt.mint.as_ref(), &opt.nonce.to_le_bytes()], bump = opt.bump)]
    pub opt: Account<'info, Opt>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = holder, associated_token::token_program = token_program)]
    pub holder_ata: InterfaceAccount<'info, TokenAccount>,
    #[account(init_if_needed, payer = holder, associated_token::mint = mint, associated_token::authority = writer, associated_token::token_program = token_program)]
    pub writer_ata: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ReclaimCall<'info> {
    #[account(mut)]
    pub writer: Signer<'info>,
    #[account(mut, close = writer, has_one = writer @ BagError::WrongWriter, has_one = mint,
        seeds = [b"opt", opt.writer.as_ref(), opt.mint.as_ref(), &opt.nonce.to_le_bytes()], bump = opt.bump)]
    pub opt: Account<'info, Opt>,
    pub mint: InterfaceAccount<'info, Mint>,
    #[account(mut, associated_token::mint = mint, associated_token::authority = opt, associated_token::token_program = token_program)]
    pub vault: InterfaceAccount<'info, TokenAccount>,
    #[account(init_if_needed, payer = writer, associated_token::mint = mint, associated_token::authority = writer, associated_token::token_program = token_program)]
    pub writer_ata: InterfaceAccount<'info, TokenAccount>,
    pub token_program: Interface<'info, TokenInterface>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ReclaimPut<'info> {
    #[account(mut)]
    pub writer: Signer<'info>,
    #[account(mut, close = writer, has_one = writer @ BagError::WrongWriter,
        seeds = [b"opt", opt.writer.as_ref(), opt.mint.as_ref(), &opt.nonce.to_le_bytes()], bump = opt.bump)]
    pub opt: Account<'info, Opt>,
}

// ---------- events and errors ----------

#[event]
pub struct OptWritten { pub opt: Pubkey, pub kind: OptKind, pub writer: Pubkey, pub mint: Pubkey, pub amount: u64, pub strike_lamports: u64, pub premium_lamports: u64, pub expiry: i64 }
#[event]
pub struct PremiumUpdated { pub opt: Pubkey, pub premium_lamports: u64, pub offer_deadline: i64 }
#[event]
pub struct OptBought { pub opt: Pubkey, pub holder: Pubkey, pub premium_lamports: u64, pub fee_lamports: u64 }
#[event]
pub struct HolderTransferred { pub opt: Pubkey, pub from: Pubkey, pub to: Pubkey }
#[event]
pub struct OptExercised { pub opt: Pubkey, pub holder: Pubkey }
#[event]
pub struct OptReclaimed { pub opt: Pubkey }

#[error_code]
pub enum BagError {
    #[msg("amount must be above zero")] ZeroAmount,
    #[msg("strike must be above zero")] ZeroStrike,
    #[msg("expiry is in the past")] ExpiryInPast,
    #[msg("expiry is more than 90 days out")] ExpiryTooFar,
    #[msg("offer deadline must be in the future and before expiry")] BadDeadline,
    #[msg("premium is below the writer's floor")] BelowFloor,
    #[msg("fee above the 5% cap")] FeeTooHigh,
    #[msg("only the writer or their pricer can reprice")] NotPricer,
    #[msg("this option is not for sale")] NotListed,
    #[msg("this option has not been bought")] NotSold,
    #[msg("this option has expired")] Expired,
    #[msg("this offer has lapsed, it needs repricing")] OfferExpired,
    #[msg("the option is still live")] StillLive,
    #[msg("you cannot buy your own option")] SelfTrade,
    #[msg("the premium changed, check the new price")] PremiumChanged,
    #[msg("wrong writer account")] WrongWriter,
    #[msg("only the holder can do this")] WrongHolder,
    #[msg("wrong treasury account")] WrongTreasury,
    #[msg("wrong option type for this instruction")] WrongKind,
    #[msg("arithmetic overflow")] Math,
}

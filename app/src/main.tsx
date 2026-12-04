import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { ClientProvider } from "@solana/react";
import { client } from "./client";
import { Header } from "./Header";
import { Markets } from "./Markets";
import { CoinPage } from "./CoinPage";
import { Portfolio } from "./Portfolio";
import { Faucet } from "./Faucet";
import { Toasts } from "./ui";
import "./styles.css";

// Hash routes: #/ markets, #/coin/<mint>, #/book, #/faucet
function useRoute() {
  const [r, setR] = useState(location.hash.slice(1) || "/");
  useEffect(() => {
    const f = () => { setR(location.hash.slice(1) || "/"); window.scrollTo(0, 0); };
    addEventListener("hashchange", f);
    return () => removeEventListener("hashchange", f);
  }, []);
  return r;
}

function App() {
  const route = useRoute();
  const [, page, arg] = route.split("/");
  return (
    <>
      <Header route={page ?? ""} />
      <main>
        {page === "coin" && arg ? <CoinPage token={arg} /> :
         page === "book" ? <Portfolio /> :
         page === "faucet" ? <Faucet /> :
         <Markets />}
      </main>
      <footer className="foot">
        <span>Prices, pools and token data by <a href="https://www.coingecko.com/en/api" target="_blank" rel="noreferrer">CoinGecko API</a>.</span>
        <span>Devnet demo. Stand in coins carry live mainnet prices.</span>
      </footer>
      <Toasts />
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ClientProvider client={client}>
      <App />
    </ClientProvider>
  </React.StrictMode>,
);

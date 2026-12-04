// Turns the Anchor IDL into a typed @solana/kit client. Run after every `anchor build`.
import { createFromRoot } from "codama";
import { rootNodeFromAnchor } from "@codama/nodes-from-anchor";
import { renderVisitor } from "@codama/renderers-js";
import idl from "../target/idl/bag_calls.json";

const codama = createFromRoot(rootNodeFromAnchor(idl as any));
await codama.accept(renderVisitor("clients/bag_calls", { deleteFolderBeforeRendering: true, formatCode: false }));
console.log("client written to clients/bag_calls");

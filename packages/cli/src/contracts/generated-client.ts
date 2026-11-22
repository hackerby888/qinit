// a client `qinit gen` wrote holds one deploy's slot and entry layouts as literals, so a later deploy can leave it behind.
import { existsSync, readFileSync } from "node:fs";
import { clientIdlDigest, type ContractIdl } from "@qinit/build";

export const DEFAULT_CLIENTS_DIR = "dist/clients";

// what a deploy says about the generated client at `clientPath`; null when there is none or it still matches.
export function staleClientNote(clientPath: string, idl: ContractIdl, slot: number): string | null {
    if (!existsSync(clientPath)) {
        return null;
    }

    const source = readFileSync(clientPath, "utf8");
    const digest = /QINIT_IDL_DIGEST = "([0-9a-f]+)"/.exec(source)?.[1];
    const generatedSlot = /typed client for \S+ \(slot (\d+)\)/.exec(source)?.[1];

    // a file with no digest is not one `qinit gen` wrote.
    if (digest === undefined) {
        return null;
    }

    const reasons: string[] = [];

    if (digest !== clientIdlDigest(idl)) {
        reasons.push("the contract's entries changed");
    }

    if (generatedSlot !== undefined && Number(generatedSlot) !== slot) {
        reasons.push(`it calls slot ${generatedSlot}, this deploy is slot ${slot}`);
    }

    return reasons.length ? `${clientPath} is out of date: ${reasons.join("; ")} — run \`qinit gen\`` : null;
}

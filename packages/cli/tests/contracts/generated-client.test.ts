// a generated client keeps one deploy's slot and entry layouts; a later deploy has to say when it left the file behind.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractIdl, generateClient } from "@qinit/build";
import { staleClientNote } from "../../src/contracts/generated-client";

const SLOT = 28;

const contract = (input: string) => `
struct CONTRACT_STATE_TYPE : public ContractBase {
  struct StateData { uint64 total; };
  struct Set_input { ${input} }; struct Set_output {};
  PUBLIC_PROCEDURE(Set) {}
  REGISTER_USER_FUNCTIONS_AND_PROCEDURES() { REGISTER_USER_PROCEDURE(Set, 1); }
};`;

const directory = mkdtempSync(join(tmpdir(), "qinit-generated-client-"));
const clientPath = join(directory, "Demo.ts");
const deployed = extractIdl(contract("uint64 value;"), "Demo", { slot: SLOT });

afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
});

test("a client generated from the deployed contract at its slot is current", () => {
    writeFileSync(clientPath, generateClient(deployed, SLOT, { runtimeImport: "./runtime" }));

    expect(staleClientNote(clientPath, deployed, SLOT)).toBeNull();
});

test("a client generated before an entry changed is called out of date", () => {
    writeFileSync(clientPath, generateClient(extractIdl(contract("uint32 value;"), "Demo", { slot: SLOT }), SLOT));

    expect(staleClientNote(clientPath, deployed, SLOT)).toBe(`${clientPath} is out of date: the contract's entries changed — run \`qinit gen\``);
});

test("a client generated for another slot is called out of date, and both reasons are named together", () => {
    writeFileSync(clientPath, generateClient(deployed, 30));
    expect(staleClientNote(clientPath, deployed, SLOT)).toBe(`${clientPath} is out of date: it calls slot 30, this deploy is slot 28 — run \`qinit gen\``);

    writeFileSync(clientPath, generateClient(extractIdl(contract("uint32 value;"), "Demo", { slot: 30 }), 30));
    expect(staleClientNote(clientPath, deployed, SLOT)).toContain("the contract's entries changed; it calls slot 30, this deploy is slot 28");
});

// the negative rows: nothing to say about a missing file or one `qinit gen` did not write.
test("no client, or a file qinit gen did not write, gets no note", () => {
    expect(staleClientNote(join(directory, "Missing.ts"), deployed, SLOT)).toBeNull();

    writeFileSync(clientPath, "export class Demo {}\n");
    expect(staleClientNote(clientPath, deployed, SLOT)).toBeNull();
});

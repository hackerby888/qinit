import { useEffect, useMemo, useState } from "react";
import { Box, Text, useApp } from "ink";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { downloadExtension } from "@qinit/core";
import { Header, Panel, KV, Select, theme } from "../../ui";
import { output, type CommandArguments } from "../../args";

const EDITORS = ["code", "cursor", "windsurf", "codium"];
const EDITOR_NAMES: Record<string, string> = { code: "VS Code", cursor: "Cursor", windsurf: "Windsurf", codium: "VSCodium" };

/** The editor command to install into: null when several are installed and a terminal is there to ask in. */
export function editorChoice(requested: string | undefined, found: readonly string[], interactive: boolean): string | null {
    if (requested) {
        return requested;
    }
    return found.length > 1 && interactive ? null : (found[0] ?? "");
}

interface Result {
    ok: boolean;
    title: string;
    rows: [string, string][];
    note?: string;
}

export function Ext({ commandArgs }: { commandArgs: CommandArguments }) {
    const { exit } = useApp();
    const sub = commandArgs.positionals[0] ?? "";
    const editor = commandArgs.get("editor");
    const vsix = commandArgs.get("vsix");
    const [busy, setBusy] = useState("installing");
    const [r, setR] = useState<Result | null>(null);
    const found = useMemo(() => EDITORS.filter((candidate) => Bun.which(candidate)), []);
    // a script or a pipe cannot answer a picker, so it keeps getting the first editor found.
    const interactive = Boolean(process.stdin.isTTY) && !output.json;
    const [chosenEditor, setChosenEditor] = useState(() => (sub === "install" ? editorChoice(editor, found, interactive) : ""));

    useEffect(() => {
        if (chosenEditor === null) return;
        (async () => {
            if (sub !== "install") {
                setR({
                    ok: false,
                    title: "usage",
                    rows: [["usage", "qinit ext install [--vsix <path>] [--editor <code|cursor|windsurf|codium>]"]],
                });
                return;
            }
            const editorCmd = chosenEditor;
            const editorPath = (editorCmd && Bun.which(editorCmd)) || editorCmd;
            if (!editorCmd || !editorPath) {
                setR({
                    ok: false,
                    title: "no editor found",
                    rows: [["looked for", EDITORS.join(", ")]],
                    note: "Install VS Code (or Cursor/Windsurf/VSCodium), or pass --editor.",
                });
                return;
            }

            let target: string;
            const rows: [string, string][] = [["editor", editorCmd]];
            if (vsix) {
                target = resolve(vsix);
                if (!existsSync(target)) {
                    setR({ ok: false, title: "vsix not found", rows: [["path", target]] });
                    return;
                }
                rows.push(["source", target]);
            } else {
                setBusy("downloading the extension");
                try {
                    const downloaded = await downloadExtension();
                    target = downloaded.path;
                    rows.push(["source", downloaded.url], ["sha256", downloaded.sha256]);
                } catch (error: any) {
                    setR({ ok: false, title: "download failed", rows, note: `${String(error?.message ?? error)}\nA local package installs with --vsix <path>.` });
                    return;
                }
                setBusy("installing");
            }

            const p = Bun.spawnSync([editorPath, "--install-extension", target], {
                stdout: "pipe",
                stderr: "pipe",
            });
            const log = ((p.stdout?.toString() ?? "") + (p.stderr?.toString() ?? "")).trim();
            const ok = p.exitCode === 0;
            setR({
                ok,
                title: ok ? "extension installed" : "install failed",
                rows,
                note: ok ? "Open a QPI contract header to start using IntelliSense and diagnostics." : log.split("\n").slice(0, 6).join("\n"),
            });
        })();
    }, [chosenEditor]);

    useEffect(() => {
        if (!r) return;
        if (output.json) process.stdout.write(JSON.stringify({ ok: r.ok, ...Object.fromEntries(r.rows), error: r.ok ? null : (r.note ?? r.title) }) + "\n");
        process.exitCode = r.ok ? 0 : 1;
        const t = setTimeout(() => exit(), 40);
        return () => clearTimeout(t);
    }, [r]);

    if (output.json) return null;
    if (chosenEditor === null)
        return (
            <Box flexDirection="column">
                <Header cmd="ext" />
                <Select
                    label="Install the extension into"
                    items={found.map((command) => ({ label: `${EDITOR_NAMES[command]} (${command})`, value: command }))}
                    onSelect={setChosenEditor}
                    onCancel={() => exit()}
                />
            </Box>
        );
    if (!r)
        return (
            <Box flexDirection="column">
                <Header cmd="ext" />
                <Text dimColor>{busy}…</Text>
            </Box>
        );
    return (
        <Box flexDirection="column">
            <Header cmd="ext" />
            <Panel title={r.ok ? r.title + " ✓" : r.title} color={r.ok ? theme.ok : theme.err}>
                <KV rows={r.rows} />
            </Panel>
            {r.note && (
                <Box marginTop={1}>
                    <Text color={r.ok ? theme.accent : theme.err} dimColor={r.ok}>
                        {r.note}
                    </Text>
                </Box>
            )}
        </Box>
    );
}

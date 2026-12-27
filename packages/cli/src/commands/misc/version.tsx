import { useEffect } from "react";
import { useApp } from "ink";
import { VERSION } from "../../version";
import { Banner } from "../../ui";
import { emitJson, output } from "../../args";

export function Version() {
    const { exit } = useApp();
    useEffect(() => {
        emitJson(true, null, { version: VERSION });
        exit();
    }, [exit]);
    if (output.json) return null;
    return <Banner version={VERSION} tagline="Build, test and deploy Qubic smart contracts" />;
}

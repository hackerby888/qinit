import type { Declaration } from "./declarations";
import type { Span } from "./source-location";

// a name written after a leading `::` that a nearer one of its name hides.
export interface HiddenName {
    name: string;
    span: Span;
    inFunction: boolean; // a function is no part of the layout the IDL reads
}

// Translation unit
export interface TranslationUnit {
    declarations: Declaration[];
    fileScoped?: ReadonlySet<string>; // the names written after a leading `::`
    hidden?: HiddenName[]; // those a function reads past a nearer name, which only the wasm backend refuses
    span: Span;
}

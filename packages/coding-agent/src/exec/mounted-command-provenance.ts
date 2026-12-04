import type { ExtensionContext } from "../extensibility/extensions/types";

/** Internal execution-context key; never populated from tool arguments. */
export const mountedCommandProvenance = Symbol("mountedCommandProvenance");

export type MountedCommandProvenance = NonNullable<ExtensionContext["mountedCommand"]>;

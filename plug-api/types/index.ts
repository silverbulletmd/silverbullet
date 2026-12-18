export type FileMeta = {
  name: string;
  created: number;
  lastModified: number;
  contentType: string;
  size: number;
  perm: "ro" | "rw";
};
/**
 * Decorates a page when it matches certain criteria
 */
export type PageDecoration = {
  prefix?: string;
  cssClasses?: string[];
  hide?: boolean;
  renderWidgets?: boolean; // Defaults to true
  /** A Feather name ("star"), a namespaced one ("feather:star"), or literal
   * SVG markup, shown alongside the page in the top bar, navigation, links,
   * and completion. */
  icon?: string;
  tree?: PageTreeDecoration;
};
export type PageTreeDecoration = {
  /** Floats the page above its lower-priority siblings (default 0). */
  priority?: number;
  hide?: boolean;
};
export type PageMeta = ObjectValue<
  {
    name: string;
    created: string; // indexing it as a string
    lastModified: string; // indexing it as a string
    perm: "ro" | "rw";
    lastOpened?: number;
    pageDecoration?: PageDecoration;
  } & Record<string, any>
>;
export type DocumentMeta = ObjectValue<
  {
    name: string;
    contentType: string;
    created: string;
    lastModified: string;
    size: number;
    perm: "ro" | "rw";
    extension: string;
  } & Record<string, any>
>;
export type SyscallMeta = LuaFunctionDocumentation & {
  name: string;
  requiredPermissions: string[];
  argCount: number;
};

export type LuaFunctionParameterDocumentation = {
  name: string;
  type?: string;
  description?: string;
  optional?: boolean;
};

export type LuaFunctionReturnDocumentation = {
  type?: string;
  description?: string;
};

export type LuaFunctionExampleDocumentation = {
  code: string;
  description?: string;
  language?: string;
};

/** Structured documentation shared by Lua functions, built-ins and syscalls. */
export type LuaFunctionDocumentation = {
  description?: string;
  parameters?: LuaFunctionParameterDocumentation[];
  returns?: LuaFunctionReturnDocumentation[];
  /** Full signatures, used for overloaded or otherwise non-standard functions. */
  signatures?: string[];
  examples?: LuaFunctionExampleDocumentation[];
  deprecated?: string | boolean;
  /** Page or page anchor containing the full documentation. */
  see?: string;
};

export type LuaFunctionInfo = LuaFunctionDocumentation & {
  name?: string;
  kind: "lua" | "builtin" | "syscall";
  source?: Record<string, unknown>;
  /**
   * Only builds a query collection, reading nothing, so
   * `index.explainQuery` may call it to explain a query over it.
   */
  collectionFactory?: boolean;
};

export type LuaPropertyInspection = {
  key: string;
  type: string;
  functionInfo?: LuaFunctionInfo;
  definition?: string;
};

export type LuaValueInspection = {
  type: string;
  functionInfo?: LuaFunctionInfo;
  definition?: string;
  properties: LuaPropertyInspection[];
};
/**
 * An ObjectValue that can be indexed by the `index` plug, needs to have a minimum of
 * two fields:
 * - ref: a unique reference (id) for the object, ideally a page reference
 * - tag: its root tag, saying what the object is (page, task, …)
 */
export type ObjectValue<T = any> = {
  ref: string;
  /** Root tag: built-in (page, item, task, …) or declared by a ```#name data block */
  tag: string;
  range?: [number, number];
  /** User tags, attached with hashtags or a `tags` attribute */
  tags?: string[];
  /** Root tag, user tags and tags inherited (from the page, parent items) */
  itags?: string[];
} & T;

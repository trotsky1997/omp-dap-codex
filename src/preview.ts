import type { Json } from "./dap/types.js";

export function previewValue(value: Json, key: string, raw = false): Json {
  if (
    raw ||
    !value ||
    typeof value[key] !== "string" ||
    value[key].length <= 512
  )
    return value;
  return {
    ...value,
    [key]: value[key].slice(0, 512).replace(/[\uD800-\uDBFF]$/, "") + "…",
    [key + "Length"]: value[key].length,
  };
}

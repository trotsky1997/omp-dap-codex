export function previewValue(value, key, raw = false) {
    if (raw ||
        !value ||
        typeof value[key] !== "string" ||
        value[key].length <= 512)
        return value;
    return {
        ...value,
        [key]: value[key].slice(0, 512).replace(/[\uD800-\uDBFF]$/, "") + "…",
        [key + "Length"]: value[key].length,
    };
}

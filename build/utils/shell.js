/** Quote `value` as a single POSIX shell word. */
export function shellQuote(value) {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}

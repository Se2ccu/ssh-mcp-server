export class ToolError extends Error {
    code;
    retriable;
    commandRan;
    constructor(code, message, retriable = false, 
    /**
     * True when the remote command really ran and ended with a non-zero exit
     * status or a signal. The message is then the command's own output, not a
     * failure of this tool.
     */
    commandRan = false) {
        super(message);
        this.code = code;
        this.retriable = retriable;
        this.commandRan = commandRan;
        this.name = "ToolError";
    }
}
export function toToolError(error, fallbackCode) {
    if (error instanceof ToolError) {
        return error;
    }
    if (error instanceof Error) {
        return new ToolError(fallbackCode, error.message, false);
    }
    return new ToolError(fallbackCode, String(error), false);
}

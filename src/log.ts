export type Level = 'info' | 'warning' | 'error';

export function log(level: Level, message: string, fields: Readonly<Record<string, unknown>> = {}): void {
    console.error(JSON.stringify({ time: new Date().toISOString(), level, message, ...fields }));
}

export function describe(error: unknown): string {
    if (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string') {
        return error.message;
    }

    return String(error);
}

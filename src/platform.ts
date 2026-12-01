import { BunPlatform, type ICorePlatform, type UploadFileLike } from '@mtcute/bun';

/** BunPlatform 的 beforeExit 在 SIGTERM 上同步关掉 sqlite，早于 client.destroy()，后者再写库就是 Database has closed。 */
export class ServicePlatform implements ICorePlatform {
    readonly #bun = new BunPlatform();

    readonly log: ICorePlatform['log'] = (...args) => this.#bun.log(...args);

    beforeExit(): () => void {
        return () => {};
    }

    getDefaultLogLevel(): number | null {
        return this.#bun.getDefaultLogLevel();
    }

    getDeviceModel(): string {
        return this.#bun.getDeviceModel();
    }

    async normalizeFile(file: UploadFileLike): Promise<{ file: UploadFileLike; fileName?: string; fileSize?: number } | null> {
        const normalized = await this.#bun.normalizeFile(file);

        if (normalized === null) {
            return null;
        }

        return {
            file: normalized.file,
            ...(normalized.fileName === undefined ? {} : { fileName: normalized.fileName }),
            ...(normalized.fileSize === undefined ? {} : { fileSize: normalized.fileSize }),
        };
    }
}

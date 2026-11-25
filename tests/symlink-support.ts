import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Windows creates file symlinks only with Developer Mode or admin (EPERM otherwise). */
export const SYMLINK_SKIP: string | false = (() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bili-symlink-probe-"));
    try {
        fs.writeFileSync(path.join(dir, "t"), "");
        fs.symlinkSync(path.join(dir, "t"), path.join(dir, "l"));
        return false;
    } catch {
        return "file symlinks unavailable (Windows needs Developer Mode or admin)";
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
})();

import fs from "node:fs";
import path from "node:path";

// Callers supply metadata only. Never serialize arbitrary requests or response bodies.
export function recordDiagnostic(file:string, record:Record<string,unknown>) {
  try {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND |
      fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK, 0o600);
    try {
      const stat = fs.fstatSync(fd);
      const line = JSON.stringify({at:new Date().toISOString(),...record})+"\n";
      if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size + Buffer.byteLength(line) > 16*1024*1024) throw Error();
      fs.writeSync(fd,line);
    } finally {fs.closeSync(fd);}
  } catch {process.stderr.write("CodeTraxis diagnostic unavailable or full: "+path.basename(file)+"\n");}
}

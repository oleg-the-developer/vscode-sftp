import { Readable, Writable } from 'stream';
import FileSystem, {
  FileEntry,
  FileType,
  FileStats,
  FileOption,
} from './fileSystem';
import RemoteFileSystem from './remoteFileSystem';
import { SSHClient } from '../remote-client';

type FileHandle = Buffer;

interface SFTPFileDescriptor {
  handle: FileHandle;
  path: string;
}

interface WriteStream extends Writable {
  handle: Buffer;
  path: string;
  flags: string;
  mode: number;
  destroy(): void;
  close(): void;
}

function toSimpleFileMode(mode: number) {
  return mode & parseInt('777', 8); // tslint:disable-line:no-bitwise
}

// https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02#section-7
const SFTP_STATUS_NAME = {
  1: 'EOF',
  2: 'NO_SUCH_FILE',
  3: 'PERMISSION_DENIED',
  4: 'FAILURE',
  5: 'BAD_MESSAGE',
  6: 'NO_CONNECTION',
  7: 'CONNECTION_LOST',
  8: 'OP_UNSUPPORTED',
};

/**
 * ssh2 builds its errors inside its own protocol callbacks, so a server status
 * response turns into a bare `Error: Failure` whose stack only contains ssh2
 * frames. Add the operation and the path(s) we asked for, otherwise there is no
 * way to tell what actually failed.
 */
function annotateError(err: any, operation: string) {
  if (!err || err.sftpOperation) {
    return err;
  }

  const statusName = SFTP_STATUS_NAME[err.code];
  const status = statusName ? ` (SFTP status ${err.code} ${statusName})` : '';
  const message = `${operation}: ${err.message || 'Unknown error'}${status}`;
  const stack = typeof err.stack === 'string' ? err.stack.split('\n') : [];
  const firstFrame = stack.findIndex(line => /^\s+at\s/.test(line));

  err.sftpOperation = operation;
  err.message = message;
  if (firstFrame !== -1) {
    err.stack = [`${err.name || 'Error'}: ${message}`, ...stack.slice(firstFrame)].join('\n');
  }

  return err;
}

function sftpRequest<T>(
  operation: string,
  invoke: (callback: (err: any, result?: T) => void) => void
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    try {
      invoke((err, result) => {
        if (err) {
          reject(annotateError(err, operation));
          return;
        }

        resolve(result as T);
      });
    } catch (err) {
      // ssh2 throws synchronously when the server doesn't advertise an
      // extension (ext_openssh_rename) or when the connection is already gone.
      reject(annotateError(err, operation));
    }
  });
}

export default class SFTPFileSystem extends RemoteFileSystem {
  get sftp() {
    return this.getClient().getFsClient();
  }

  toFileStat(stat): FileStats {
    return {
      type: FileSystem.getFileTypecharacter(stat),
      mode: toSimpleFileMode(stat.mode), // tslint:disable-line:no-bitwise
      size: stat.size,
      mtime: this.toLocalTime(stat.mtime * 1000),
      atime: this.toLocalTime(stat.atime * 1000),
    };
  }

  toFileEntry(fullPath, item): FileEntry {
    return {
      fspath: fullPath,
      name: item.filename,
      ...this.toFileStat(item.attrs),
    };
  }

  _createClient(option) {
    return new SSHClient(option);
  }

  async lstat(path: string): Promise<FileStats> {
    const stat = await sftpRequest(`lstat '${path}'`, cb => this.sftp.lstat(path, cb));
    return this.toFileStat(stat);
  }

  async open(
    path: string,
    flags: string,
    mode?: number
  ): Promise<SFTPFileDescriptor> {
    const handle = await sftpRequest<FileHandle>(`open '${path}' (flags ${flags})`, cb =>
      this.sftp.open(path, flags, mode, cb)
    );

    return {
      path,
      handle,
    };
  }

  // `async` on the methods below is deliberate: callers rely on a rejected
  // promise rather than a synchronous throw.
  async close(fd: SFTPFileDescriptor): Promise<void> {
    return sftpRequest<void>(`close '${fd.path}'`, cb => this.sftp.close(fd.handle, cb));
  }

  async fstat(fd: SFTPFileDescriptor): Promise<FileStats> {
    try {
      return this.toFileStat(
        await sftpRequest(`fstat '${fd.path}'`, cb => this.sftp.fstat(fd.handle, cb))
      );
    } catch (err) {
      // Try stat() for sftp servers that may not support fstat() for
      // whatever reason
      // see WriteStream.prototype.open in ssh2-streams.
      try {
        return this.toFileStat(
          await sftpRequest(`stat '${fd.path}'`, cb => this.sftp.stat(fd.path, cb))
        );
      } catch {
        // report the fstat failure, it's the one we actually asked for
        throw err;
      }
    }
  }

  async futimes(fd: SFTPFileDescriptor, atime: number, mtime: number): Promise<void> {
    return sftpRequest<void>(`futimes '${fd.path}'`, cb =>
      this.sftp.futimes(
        fd.handle,
        this.toRemoteTimeInSecnonds(atime),
        this.toRemoteTimeInSecnonds(mtime),
        cb
      )
    );
  }

  async fchmod(fd: SFTPFileDescriptor, mode: number): Promise<void> {
    try {
      await sftpRequest<void>(`fchmod '${fd.path}'`, cb => this.sftp.fchmod(fd.handle, mode, cb));
    } catch (err) {
      // Try chmod() for sftp servers that may not support fchmod() for
      // whatever reason
      // see WriteStream.prototype.open in ssh2-streams.
      try {
        await this.chmod(fd.path, mode);
      } catch {
        // report the fchmod failure, it's the one we actually asked for
        throw err;
      }
    }
  }

  async chmod(path: string, mode: number): Promise<void> {
    return sftpRequest<void>(`chmod '${path}' to ${mode.toString(8)}`, cb =>
      this.sftp.chmod(path, mode, cb)
    );
  }

  get(path, option?: FileOption): Promise<Readable> {
    return new Promise((resolve, reject) => {
      // const opt = { ...option, autoDestroy: false };
      try {
        // const stream = this.sftp.createReadStream(path, opt);
        const stream = this.sftp.createReadStream(path, option);
        resolve(stream);
      } catch (err) {
        reject(annotateError(err, `read '${path}'`));
      }
    });
  }

  async rename(srcPath: string, destPath: string): Promise<void> {
    return sftpRequest<void>(`rename '${srcPath}' to '${destPath}'`, cb =>
      this.sftp.rename(srcPath, destPath, cb)
    );
  }

  // See: https://github.com/mscdex/ssh2/issues/1054
  async renameAtomic(srcPath: string, destPath: string): Promise<void> {
    return sftpRequest<void>(`posix-rename '${srcPath}' to '${destPath}'`, cb =>
      this.sftp.ext_openssh_rename(srcPath, destPath, cb)
    );
  }

  async put(input: Readable, path, option?: FileOption): Promise<void> {
    if (option && option.fd) {
      const fd = option.fd as SFTPFileDescriptor;
      // const opt = { ...option, handle: fd.handle, autoDestroy: false };
      const opt = { ...option, handle: fd.handle };
      delete opt.fd;

      if (opt.mode) {
        // mode will get ignored if handle passed in.
        // call chmod manunally.
        try {
          await this.fchmod(fd, opt.mode);
        } catch {
          // ignore error
        }
      }

      return this._put(input, path, opt);
    }

    return this._put(input, path, option);
  }

  async readlink(path: string): Promise<string> {
    return sftpRequest<string>(`readlink '${path}'`, cb => this.sftp.readlink(path, cb));
  }

  async symlink(targetPath: string, path: string): Promise<void> {
    return sftpRequest<void>(`symlink '${path}' to '${targetPath}'`, cb =>
      this.sftp.symlink(targetPath, path, cb)
    );
  }

  async mkdir(dir: string): Promise<void> {
    return sftpRequest<void>(`mkdir '${dir}'`, cb => this.sftp.mkdir(dir, cb));
  }

  async ensureDir(dir: string): Promise<void> {
    // test is root path
    // win: c:/, c://, c:\, c:\\
    // *nix: /
    if (dir === '/' || dir.match(/^[a-zA-Z]:(\/|\\)\1?$/)) {
      return;
    }

    let err;
    try {
      await this.mkdir(dir);
      return;
    } catch (error) {
      // avoid nested code block
      err = error;
    }

    switch (err.code) {
      case 2:
        const parentPath = this.pathResolver.dirname(dir);
        if (parentPath === dir) throw err;
        await this.ensureDir(parentPath);
        await this.mkdir(dir);
        break;

      // In the case of any other error, just see if there's a dir
      // there already.  If so, then hooray!  If not, then something
      // is borked.
      default:
        try {
          const stat = await this.lstat(dir);
          if (stat.type !== FileType.Directory) throw err;
        } catch {
          // if the stat fails, then that's super weird.
          // let the original error be the failure reason
          throw err;
        }
        break;
    }
  }

  async list(dir: string, { showHiddenFiles = true } = {}): Promise<FileEntry[]> {
    const result = await sftpRequest<any[]>(`readdir '${dir}'`, cb => this.sftp.readdir(dir, cb));

    return result.map(item =>
      this.toFileEntry(this.pathResolver.join(dir, item.filename), item)
    );
  }

  async unlink(path: string): Promise<void> {
    return sftpRequest<void>(`unlink '${path}'`, cb => this.sftp.unlink(path, cb));
  }

  rmdir(path: string, recursive: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!recursive) {
        sftpRequest<void>(`rmdir '${path}'`, cb => this.sftp.rmdir(path, cb)).then(resolve, reject);
        return;
      }

      this.list(path).then(
        fileEntries => {
          if (!fileEntries.length) {
            this.rmdir(path, false).then(resolve, e => {
              reject(e);
            });
            return;
          }

          const rmPromises = fileEntries.map(file => {
            if (file.type === FileType.Directory) {
              return this.rmdir(file.fspath, true);
            }
            return this.unlink(file.fspath);
          });

          Promise.all(rmPromises)
            .then(() => this.rmdir(path, false))
            .then(resolve, e => {
              // BUG just reject will occur weird bug.
              reject(e);
            });
        },
        err => {
          reject(err);
        }
      );
    });
  }

  private _put(
    input: Readable,
    path,
    option?: {
      flags?: string;
      encoding?: string;
      mode?: number;
      autoClose?: boolean;
      handle?: FileHandle;
    }
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let writer: WriteStream;
      try {
        writer = this.sftp.createWriteStream(path, option);
      } catch (err) {
        return reject(annotateError(err, `write '${path}'`));
      }

      writer
        .once('error', err => reject(annotateError(err, `write '${path}'`)))
        .once('finish', resolve); // transffered

      input.once('error', err => {
        reject(err);
        writer.end();
      });
      input.pipe(writer);
    });
  }
}

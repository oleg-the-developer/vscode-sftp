import * as fse from 'fs-extra';
import { refreshRemoteExplorer } from './shared';
import { fileOperations, FileType } from '../core';
import createFileHandler from './createFileHandler';
import { FileHandleOption } from './option';
import logger from '../logger';

export const removeRemote = createFileHandler<FileHandleOption & { skipDir?: boolean }>({
  name: 'removeRemote',
  async handle(option) {
    const remoteFs = await this.fileService.getRemoteFileSystem(this.config);
    const { remoteFsPath } = this.target;
    const stat = await remoteFs.lstat(remoteFsPath);
    let promise;
    switch (stat.type) {
      case FileType.Directory:
        if (option.skipDir) {
          return;
        }

        promise = fileOperations.removeDir(remoteFsPath, remoteFs, {});
        break;
      case FileType.File:
      case FileType.SymbolicLink:
        promise = fileOperations.removeFile(remoteFsPath, remoteFs, {});
        break;
      default:
        logger.warn(`Unsupported file type (type = ${stat.type}). File ${remoteFsPath}`);
    }
    await promise;
  },
  transformOption() {
    const config = this.config;
    return {
      ignore: config.ignore,
    };
  },
  afterHandle() {
    refreshRemoteExplorer(this.target, false);
  },
});

export const removeBoth = createFileHandler<FileHandleOption & { skipDir?: boolean }>({
  name: 'removeBoth',
  async handle(option) {
    const { remoteFsPath, localFsPath } = this.target;

    // remove remote (skip gracefully if it doesn't exist)
    try {
      const remoteFs = await this.fileService.getRemoteFileSystem(this.config);
      const stat = await remoteFs.lstat(remoteFsPath);
      switch (stat.type) {
        case FileType.Directory:
          if (!option.skipDir) {
            await fileOperations.removeDir(remoteFsPath, remoteFs, {});
          }
          break;
        case FileType.File:
        case FileType.SymbolicLink:
          await fileOperations.removeFile(remoteFsPath, remoteFs, {});
          break;
        default:
          logger.warn(`Unsupported file type (type = ${stat.type}). File ${remoteFsPath}`);
      }
    } catch (error) {
      logger.warn(`removeBoth: skip remote ${remoteFsPath} (${error.message})`);
    }

    // remove local (idempotent; handles both files and directories)
    await fse.remove(localFsPath);
  },
  transformOption() {
    const config = this.config;
    return {
      ignore: config.ignore,
    };
  },
  afterHandle() {
    refreshRemoteExplorer(this.target, false);
  },
});

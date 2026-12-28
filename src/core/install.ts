import path from 'node:path';
import { FileSystem, GitClient, InstallOptions, InstallResult, LockedSkill } from './types';
import { getAgentSymlinkPath, getSkillsInstallPath, getSkillsRoot } from './config';
import { SkillInstallError } from './errors';

function isStrictlyInside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function resolveAgent(options: InstallOptions): string | null {
  return options.agent ?? process.env.SKILLETON_AGENT ?? process.env.AGENT ?? null;
}

/**
 * Skill installer class.
 *
 * This class is responsible for installing skills from a locked skills file.
 * It uses the GitClient to clone and export skills, and the FileSystem to manage files.
 */
export class SkillInstaller {
  constructor(
    private readonly fs: FileSystem,
    private readonly git: GitClient,
  ) {}

  /**
   * Install skills from a locked skills file.
   *
   * @param skills - The skills to install.
   * @param options - The installation options.
   * @returns A promise that resolves to an array of installation results.
   * @throws {SkillInstallError} If a skill is missing SKILL.md after export.
   */
  async install(skills: LockedSkill[], options: InstallOptions = {}): Promise<InstallResult[]> {
    if (!skills.length) {
      return [];
    }

    const cwd = options.cwd ?? process.cwd();
    await this.fs.ensureDir(getSkillsRoot(cwd));
    const agent = resolveAgent(options);
    const results: InstallResult[] = [];

    for (const skill of skills) {
      const targetDir = await this.resolveDestination(
        getSkillsInstallPath(skill.name, cwd),
        getSkillsInstallPath('', cwd),
        cwd,
      );
      const symlinkPath = agent
        ? await this.resolveDestination(
            getAgentSymlinkPath(agent, skill.name, cwd),
            getAgentSymlinkPath('', '', cwd),
            cwd,
          )
        : null;

      await this.assertReplaceable(targetDir);
      if (symlinkPath) {
        await this.assertReplaceable(symlinkPath);
      }

      const repoPath = await this.git.ensureRepo(skill.repo);
      await this.git.exportPath(repoPath, skill.commit, targetDir, skill.path);
      await this.assertSkillMetadata(targetDir, skill);
      if (symlinkPath) {
        await this.fs.symlink(targetDir, symlinkPath);
      }

      results.push({
        name: skill.name,
        installPath: targetDir,
        commit: skill.commit,
      });
    }

    return results;
  }

  // Destinations are deleted before being written, so they must resolve inside the project.
  // Symlinked parents are allowed as long as they stay in the project and out of `.git`, where
  // skill content could be executed as hooks. The destination itself may be a symlink: it gets
  // unlinked, not followed, which is why a trailing separator is dropped from the returned path.
  private async resolveDestination(requested: string, root: string, cwd: string): Promise<string> {
    const target = path.join(path.dirname(requested), path.basename(requested));
    const realProject = await this.fs.realpath(path.resolve(cwd));
    // Resolving the target itself catches filesystem aliases such as the NTFS short name `GIT~1`
    const realTarget = (await this.fs.isSymlink(target))
      ? path.join(await this.realpathAllowMissing(path.resolve(path.dirname(target))), path.basename(target))
      : await this.realpathAllowMissing(path.resolve(target));
    const segments = path.relative(realProject, realTarget).split(path.sep);
    if (
      !isStrictlyInside(root, target) ||
      !isStrictlyInside(realProject, realTarget) ||
      segments.some((segment) => segment.toLowerCase() === '.git')
    ) {
      throw new SkillInstallError(`Unsafe install destination: ${target} -> ${realTarget}`);
    }
    return target;
  }

  // A symlinked parent can point at project sources, so only replace what looks like a skill
  private async assertReplaceable(target: string): Promise<void> {
    if ((await this.fs.isSymlink(target)) || !(await this.fs.pathExists(target))) {
      return;
    }
    if (await this.fs.pathExists(path.join(target, 'SKILL.md'))) {
      return;
    }
    if ((await this.fs.isDirectory(target)) && (await this.fs.readDir(target)).length === 0) {
      return;
    }
    throw new SkillInstallError(`Refusing to replace ${target}: it is not an installed skill. Remove it and retry.`);
  }

  private async realpathAllowMissing(target: string): Promise<string> {
    try {
      return await this.fs.realpath(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || (await this.fs.isSymlink(target))) {
        throw new SkillInstallError(`Cannot resolve install destination ${target}: ${(error as Error).message}`);
      }
      return path.join(await this.realpathAllowMissing(path.dirname(target)), path.basename(target));
    }
  }

  private async assertSkillMetadata(targetDir: string, skill: LockedSkill) {
    const skillFile = path.join(targetDir, 'SKILL.md');
    if (!(await this.fs.pathExists(targetDir))) {
      throw new SkillInstallError(`Skill path missing after export: ${skill.name}`);
    }
    if (!(await this.fs.pathExists(skillFile))) {
      throw new SkillInstallError(`Missing SKILL.md for ${skill.name} (repo: ${skill.repo}, path: ${skill.path})`);
    }
  }
}

import os from 'node:os';
import path from 'node:path';
import { NodeFileSystem } from '../src/core/filesystem';
import { SkillInstaller } from '../src/core/install';
import { FileSystem, GitClient, LockedSkill } from '../src/core/types';
import { SkillInstallError } from '../src/core/errors';
import { createMockedFileSystem } from './helpers/mocked-filesystem';

const createGitMock = (): jest.Mocked<GitClient> => ({
  ensureRepo: jest.fn(),
  exportPath: jest.fn(),
});

const skill: LockedSkill = {
  name: 'alpha',
  repo: 'https://github.com/acme/skills',
  path: 'alpha',
  ref: 'main',
  commit: 'abcdef1234567890abcdef1234567890abcdef12',
  timestamp: '2024-01-01T00:00:00.000Z',
};

describe('SkillInstaller', () => {
  let fsMock: jest.Mocked<FileSystem>;
  let gitMock: jest.Mocked<GitClient>;
  let installer: SkillInstaller;

  beforeEach(() => {
    fsMock = createMockedFileSystem();
    gitMock = createGitMock();
    installer = new SkillInstaller(fsMock, gitMock);
    gitMock.ensureRepo.mockResolvedValue('/cache/skills/alpha');
    gitMock.exportPath.mockResolvedValue();
    fsMock.ensureDir.mockResolvedValue();
  });

  it('returns empty array when no skills provided', async () => {
    const result = await installer.install([]);
    expect(result).toEqual([]);
    expect(gitMock.ensureRepo).not.toHaveBeenCalled();
  });

  it('installs a skill successfully', async () => {
    fsMock.pathExists.mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce(true);

    const result = await installer.install([skill], { cwd: '/workspace' });

    expect(fsMock.ensureDir).toHaveBeenCalledWith(path.join('/workspace', '.skilleton'));
    expect(gitMock.ensureRepo).toHaveBeenCalledWith(skill.repo);
    expect(gitMock.exportPath).toHaveBeenCalledWith(
      '/cache/skills/alpha',
      skill.commit,
      path.join('/workspace/.skilleton/skills', skill.name),
      skill.path,
    );
    expect(result).toEqual([
      {
        name: skill.name,
        commit: skill.commit,
        installPath: path.join('/workspace/.skilleton/skills', skill.name),
      },
    ]);
  });

  it('throws SkillInstallError when target directory is missing', async () => {
    fsMock.pathExists.mockResolvedValueOnce(false).mockResolvedValueOnce(false);

    await expect(installer.install([skill])).rejects.toStrictEqual(
      new SkillInstallError('Skill path missing after export: alpha'),
    );
  });

  it('throws SkillInstallError when SKILL.md is missing', async () => {
    fsMock.pathExists.mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await expect(installer.install([skill])).rejects.toStrictEqual(
      new SkillInstallError('Missing SKILL.md for alpha (repo: https://github.com/acme/skills, path: alpha)'),
    );
  });

  it('creates agent symlink when option provided', async () => {
    fsMock.pathExists.mockResolvedValue(true);
    await installer.install([skill], { agent: 'bot', cwd: '/workspace' });
    expect(fsMock.symlink).toHaveBeenCalledWith(
      path.join('/workspace/.skilleton/skills', skill.name),
      path.join('/workspace/.skilleton/agents', 'bot', skill.name),
    );
  });

  it('uses SKILLETON_AGENT env var when set', async () => {
    fsMock.pathExists.mockResolvedValue(true);
    const original = process.env.SKILLETON_AGENT;
    process.env.SKILLETON_AGENT = 'env-bot';
    try {
      await installer.install([skill], { cwd: '/workspace' });
      expect(fsMock.symlink).toHaveBeenCalledWith(
        path.join('/workspace/.skilleton/skills', skill.name),
        path.join('/workspace/.skilleton/agents', 'env-bot', skill.name),
      );
    } finally {
      if (original === undefined) {
        delete process.env.SKILLETON_AGENT;
      } else {
        process.env.SKILLETON_AGENT = original;
      }
    }
  });

  it('propagates installs for multiple skills', async () => {
    const secondSkill: LockedSkill = {
      ...skill,
      name: 'beta',
      path: 'beta',
      commit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    };
    fsMock.pathExists.mockResolvedValue(true);

    const result = await installer.install([skill, secondSkill]);

    expect(result).toHaveLength(2);
    expect(gitMock.ensureRepo).toHaveBeenCalledTimes(2);
  });

  it.each(['', '.', '..', '../escape', '../../../../home/victim/.ssh', 'nested/..', 'nested/../../escape', '.git'])(
    'rejects unsafe skill name %j',
    async (name) => {
      fsMock.pathExists.mockResolvedValue(true);

      await expect(installer.install([{ ...skill, name }], { cwd: '/workspace' })).rejects.toThrow(
        'Unsafe install destination',
      );
      expect(gitMock.exportPath).not.toHaveBeenCalled();
    },
  );

  it.each(['my skill', '@scope/name', '..config', '%2e%2e%2fescape', '\uff0e\uff0e', '/etc'])(
    'keeps skill name %j inside the install root',
    async (name) => {
      fsMock.pathExists.mockResolvedValue(true);

      const [result] = await installer.install([{ ...skill, name }], { cwd: '/workspace' });

      expect(result.installPath).toBe(path.join('/workspace/.skilleton/skills', name));
    },
  );

  describe('with a symlinked install root', () => {
    const realFs = new NodeFileSystem();
    let root: string;
    let project: string;
    let victim: string;

    beforeEach(async () => {
      root = await realFs.mkdtemp(path.join(os.tmpdir(), 'skilleton-test-'));
      project = path.join(root, 'project');
      victim = path.join(root, 'victim');
      await realFs.ensureDir(project);
      await realFs.writeJson(path.join(victim, 'alpha', 'SKILL.md'), 'precious');
      installer = new SkillInstaller(realFs, gitMock);
    });

    afterEach(async () => {
      await realFs.remove(root);
    });

    it.each(['.skilleton', '.skilleton/skills'])('rejects %s pointing outside the project', async (link) => {
      await realFs.symlink(victim, path.join(project, link));

      await expect(installer.install([skill], { cwd: project })).rejects.toThrow(SkillInstallError);
      expect(gitMock.exportPath).not.toHaveBeenCalled();
    });

    it.each(['.skilleton', '.skilleton/skills'])('allows %s pointing inside the project', async (link) => {
      const shared = path.join(project, 'shared');
      const installed = link === '.skilleton' ? path.join(shared, 'skills', 'alpha') : path.join(shared, 'alpha');
      await realFs.writeJson(path.join(installed, 'SKILL.md'), '# alpha');
      await realFs.symlink(shared, path.join(project, link));

      const [result] = await installer.install([skill], { cwd: project, agent: 'bot' });

      expect(result.installPath).toBe(path.join(project, '.skilleton', 'skills', 'alpha'));
      expect(gitMock.exportPath).toHaveBeenCalledTimes(1);
      expect(await realFs.isSymlink(path.join(project, '.skilleton', 'agents', 'bot', 'alpha'))).toBe(true);
    });

    it('never passes a trailing separator that would follow a symlinked skill', async () => {
      await realFs.symlink(path.join(victim, 'alpha'), path.join(project, '.skilleton', 'skills', 'alpha'));

      await installer.install([{ ...skill, name: 'alpha/' }], { cwd: project });

      expect(gitMock.exportPath.mock.calls[0][2]).toBe(path.join(project, '.skilleton', 'skills', 'alpha'));
    });

    it('rejects .skilleton/skills pointing into .git', async () => {
      await realFs.ensureDir(path.join(project, '.git', 'hooks'));
      await realFs.symlink('../.git', path.join(project, '.skilleton', 'skills'));

      await expect(installer.install([{ ...skill, name: 'hooks' }], { cwd: project })).rejects.toThrow(
        'Unsafe install destination',
      );
      expect(gitMock.exportPath).not.toHaveBeenCalled();
    });

    it('rejects a destination that resolves to the project itself', async () => {
      await realFs.symlink(root, path.join(project, '.skilleton', 'skills'));

      await expect(installer.install([{ ...skill, name: 'project' }], { cwd: project })).rejects.toThrow(
        'Unsafe install destination',
      );
      expect(gitMock.exportPath).not.toHaveBeenCalled();
    });

    it.each([
      ['skills', 'src', undefined],
      ['agents', 'lib', 'src'],
    ])('does not replace project files through a symlinked %s directory', async (dir, name, agent) => {
      const source = path.join(project, 'src', 'lib', 'local.json');
      await realFs.writeJson(source, 'untracked');
      await realFs.symlink('..', path.join(project, '.skilleton', dir));
      const target = dir === 'skills' ? 'src' : name;

      await expect(installer.install([{ ...skill, name: target }], { cwd: project, agent })).rejects.toThrow(
        'Refusing to replace',
      );
      expect(await realFs.pathExists(source)).toBe(true);
      expect(gitMock.exportPath).not.toHaveBeenCalled();
    });

    it('rejects a dangling .skilleton/skills symlink', async () => {
      await realFs.symlink(path.join(root, 'missing'), path.join(project, '.skilleton', 'skills'));

      await expect(installer.install([skill], { cwd: project })).rejects.toThrow('Cannot resolve install destination');
      expect(gitMock.exportPath).not.toHaveBeenCalled();
    });

    it('rejects an agent that escapes the agents directory', async () => {
      await expect(installer.install([skill], { cwd: project, agent: '../skills' })).rejects.toThrow(
        'Unsafe install destination',
      );
      expect(gitMock.exportPath).not.toHaveBeenCalled();
    });

    it('rejects .skilleton/agents pointing outside the project', async () => {
      await realFs.writeJson(path.join(project, '.skilleton', 'skills', 'alpha', 'SKILL.md'), '# alpha');
      await realFs.ensureDir(path.join(victim, 'bot', 'alpha'));
      await realFs.symlink(victim, path.join(project, '.skilleton', 'agents'));

      await expect(installer.install([skill], { cwd: project, agent: 'bot' })).rejects.toThrow(SkillInstallError);
      expect(await realFs.isSymlink(path.join(victim, 'bot', 'alpha'))).toBe(false);
    });
  });
});

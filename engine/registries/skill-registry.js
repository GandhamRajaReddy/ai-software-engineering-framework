/**
 * Enhanced Runtime Skill Registry
 * Bridges cli/skill-registry.js with stack/stage/capability metadata classification
 * and pre-execution local static prompt-safety screening.
 */

const crypto = require('node:crypto');
const { SkillRegistry: BaseSkillRegistry } = require('../../cli/skill-registry');
const { scanContent } = require('../../cli/skillspector-scanner');

class EngineSkillRegistry extends BaseSkillRegistry {
  constructor(skillsDir = null) {
    super(skillsDir);
    this._classifyAllSkills();
  }

  _classifyAllSkills() {
    for (const [dirName, skill] of this.skillsCache.entries()) {
      const scan = scanContent(skill.rawContent, `${dirName}/SKILL.md`);
      skill.securityClean = scan.summary.critical === 0 && scan.summary.high === 0;
      skill.stacks = this._inferStacks(dirName);
      skill.stages = this._inferStages(dirName);
    }
  }

  _inferStacks(dirName) {
    if (dirName.includes('fastapi')) return ['fastapi-postgres'];
    if (dirName.includes('django')) return ['django-drf'];
    if (dirName.includes('golang')) return ['go-microservice'];
    if (dirName.includes('springboot')) return ['springboot-enterprise'];
    if (dirName.includes('nodejs')) return ['mern', 'modern-ts-fullstack'];
    return ['*'];
  }

  _inferStages(dirName) {
    if (dirName.includes('stack-selection')) return [1, 2];
    if (dirName.includes('token-budget')) return [3];
    if (dirName.includes('verification') || dirName.includes('testing') || dirName.includes('skillspector')) return [5];
    if (dirName.includes('deployment')) return [6, 7];
    return [4];
  }

  /**
   * Filters skills by compatibility with a target stack and stage, blocking unsafe skills
   */
  discoverCompatibleSkills({ stack = null, stageIndex = null } = {}) {
    const out = [];
    for (const skill of this.skillsCache.values()) {
      if (!skill.securityClean) continue;
      if (stack && !skill.stacks.includes('*') && !skill.stacks.includes(stack)) continue;
      if (stageIndex !== null && !skill.stages.includes(stageIndex) && !skill.stages.includes(4)) continue;
      out.push(skill);
    }
    return out;
  }

  resolveSkillBundle(requestedSkillNames = []) {
    const approved = new Map();
    const isSafe = (name, ancestors, bundle) => {
      const skill = this.skillsCache.get(name);
      if (!skill?.securityClean || ancestors.has(name)) return false;
      if (bundle.has(name)) return true;
      ancestors.add(name);
      const safe = skill.dependencies.every(dependency => isSafe(dependency, ancestors, bundle));
      ancestors.delete(name);
      if (safe) bundle.set(name, skill);
      return safe;
    };

    for (const name of requestedSkillNames) {
      const bundle = new Map();
      if (!isSafe(name, new Set(), bundle)) continue;
      for (const [skillName, skill] of bundle) approved.set(skillName, skill);
    }
    return Array.from(approved.values());
  }

  /**
   * Resolves required + optional skills with cryptographic bundle digest and fail-closed blocking on missing/unsafe mandatory skills.
   */
  resolveRequiredSkillBundle(requiredSkillNames = [], optionalSkillNames = []) {
    const blockedMandatory = [];
    const validateOne = (name, ancestors, bundle, rootName, failList) => {
      const skill = this.skillsCache.get(name);
      if (!skill) {
        if (failList) failList.push({ skill: rootName, reason: `Missing skill "${name}" in closure` });
        return false;
      }
      if (!skill.securityClean) {
        if (failList) failList.push({ skill: rootName, reason: `Skill "${name}" failed static security scan` });
        return false;
      }
      if (ancestors.has(name)) {
        if (failList) failList.push({ skill: rootName, reason: `Dependency cycle detected at "${name}"` });
        return false;
      }
      if (bundle.has(name)) return true;
      ancestors.add(name);
      const ok = skill.dependencies.every(dep => validateOne(dep, ancestors, bundle, rootName, failList));
      ancestors.delete(name);
      if (ok) bundle.set(name, skill);
      return ok;
    };

    const resolvedMap = new Map();
    for (const reqName of requiredSkillNames) {
      const bundle = new Map();
      if (validateOne(reqName, new Set(), bundle, reqName, blockedMandatory)) {
        for (const [k, v] of bundle) resolvedMap.set(k, v);
      }
    }
    if (blockedMandatory.length > 0) {
      const detail = blockedMandatory.map(b => `${b.skill}: ${b.reason}`).join('; ');
      throw new Error(`[Mandatory Skill Blocked] ${detail}`);
    }

    for (const optName of optionalSkillNames) {
      const bundle = new Map();
      if (validateOne(optName, new Set(), bundle, optName, null)) {
        for (const [k, v] of bundle) resolvedMap.set(k, v);
      }
    }

    const skills = Array.from(resolvedMap.values());
    const skillBundleDigest = crypto
      .createHash('sha256')
      .update(JSON.stringify(skills.map(s => ({ dir: s.dirName, sha256: s.sha256 }))))
      .digest('hex');

    return { skills, skillBundleDigest };
  }

}

module.exports = {
  EngineSkillRegistry
};

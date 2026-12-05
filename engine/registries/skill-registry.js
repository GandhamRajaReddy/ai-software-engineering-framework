/**
 * Enhanced Runtime Skill Registry
 * Bridges cli/skill-registry.js with stack/stage/capability metadata classification
 * and pre-execution NVIDIA SkillSpector prompt-safety screening.
 */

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

  /**
   * Overrides context assembly to enforce SkillSpector screening before prompt injection
   */
  assembleSkillContext(requestedSkillNames = [], tokenBudget = 3000) {
    const safeNames = requestedSkillNames.filter(name => {
      const sk = this.skillsCache.get(name);
      return !sk || sk.securityClean !== false;
    });
    return super.assembleSkillContext(safeNames, tokenBudget);
  }
}

module.exports = {
  EngineSkillRegistry
};

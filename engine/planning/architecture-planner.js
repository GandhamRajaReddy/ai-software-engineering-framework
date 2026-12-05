/**
 * Architecture Planner
 * Connects RequirementsPlanner profile dynamically to StackEvaluator,
 * TemplateRegistry, and AgentRegistry to select the optimal stack, skills, and specialist team.
 */

const { evaluateStack, PRESET_STACKS } = require('../../cli/stack-evaluator');
const { RequirementsPlanner } = require('./requirements-planner');

class ArchitecturePlanner {
  constructor(options = {}) {
    this.templateRegistry = options.templateRegistry || null;
    this.agentRegistry = options.agentRegistry || null;
  }

  planArchitecture({ problemStatement = '', proposedStack = null, deploymentTarget = 'staging' } = {}) {
    const profile = RequirementsPlanner.analyzeProblemProfile(problemStatement);
    const text = (problemStatement || '').toLowerCase();

    const explicitlyJava = /\b(java|spring|springboot|jvm)\b/.test(text) || (proposedStack && proposedStack.includes('spring'));
    const explicitlyGo = /\b(golang|\bgo\b|gin|fiber)\b/.test(text) || (proposedStack && proposedStack.includes('go'));
    const explicitlyPython = /\b(python|fastapi|django)\b/.test(text) || profile.aiIntegration || (proposedStack && (proposedStack.includes('fastapi') || proposedStack.includes('django')));

    const defaultProposal = proposedStack || (explicitlyPython ? 'fastapi-postgres' : (explicitlyGo ? 'go-microservice' : (explicitlyJava ? 'springboot-enterprise' : 'modern-ts-fullstack')));
    const evaluation = evaluateStack(profile, defaultProposal);

    // Filter ranked stacks to validated primary profiles unless Java/Go was explicitly requested
    const primaryProfiles = new Set(['modern-ts-fullstack', 'fastapi-postgres', 'django-drf', 'mern']);
    if (explicitlyJava) primaryProfiles.add('springboot-enterprise');
    if (explicitlyGo) primaryProfiles.add('go-microservice');

    const bestEligible = (evaluation.rankedStacks || []).find(([k]) => primaryProfiles.has(k));
    const selectedStack = bestEligible
      ? bestEligible[0]
      : ((evaluation.rankedStacks && evaluation.rankedStacks[0] && typeof evaluation.rankedStacks[0][0] === 'string') ? evaluation.rankedStacks[0][0] : defaultProposal);
    const stackMeta = PRESET_STACKS[selectedStack] || (evaluation.recommendedStack && evaluation.recommendedStack.stack) || PRESET_STACKS['modern-ts-fullstack'];

    const blueprint = this.templateRegistry
      ? this.templateRegistry.selectBlueprintForProfile(profile)
      : null;

    const specialists = this.agentRegistry
      ? this.agentRegistry.selectSpecialistsForProject({ ...profile, deploymentTarget })
      : [];

    return {
      profile,
      proposedStack: defaultProposal,
      selectedStack,
      evaluation,
      blueprint,
      recommendedSkills: stackMeta.recommendedSkills || [],
      specialists: specialists.map(s => s.agent_id)
    };
  }
}

module.exports = {
  ArchitecturePlanner
};

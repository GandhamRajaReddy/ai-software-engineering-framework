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
    const profile = RequirementsPlanner.analyzeProblemProfile(problemStatement, proposedStack);
    const text = (problemStatement || '').toLowerCase();
    const langConstraint = profile.hardConstraints && profile.hardConstraints.languageConstraint;

    const explicitlyJava = langConstraint ? langConstraint === 'java' : /\b(java|spring|springboot|jvm)\b/.test(text) || (proposedStack && proposedStack.includes('spring'));
    const explicitlyGo = langConstraint ? langConstraint === 'go' : /\b(golang|\bgo\b|gin|fiber)\b/.test(text) || (proposedStack && /^go(?:-|$)/.test(proposedStack));
    const explicitlyRust = langConstraint ? langConstraint === 'rust' : /\b(rust|actix|axum)\b/.test(text) || (proposedStack && proposedStack.includes('rust'));
    const explicitlyPython = langConstraint ? langConstraint === 'python' : /\b(python|fastapi|django)\b/.test(text) || profile.aiIntegration || (proposedStack && (proposedStack.includes('fastapi') || proposedStack.includes('django')));

    const defaultProposal = proposedStack || (explicitlyRust ? 'rust-service' : (explicitlyGo ? 'go-microservice' : (explicitlyJava ? 'springboot-enterprise' : (explicitlyPython ? 'fastapi-postgres' : 'modern-ts-fullstack'))));
    const evaluation = evaluateStack(profile, defaultProposal);

    // Preserve explicit hard language constraints cleanly; never silently replace Go/Java/Python with Node!
    let selectedStack;
    if (explicitlyRust) {
      selectedStack = 'rust-service';
    } else if (explicitlyGo) {
      selectedStack = 'go-microservice';
    } else if (explicitlyJava) {
      selectedStack = 'springboot-enterprise';
    } else if (explicitlyPython) {
      selectedStack = (proposedStack && proposedStack.includes('django')) || /\bdjango\b/.test(text) ? 'django-drf' : 'fastapi-postgres';
    } else {
      const primaryProfiles = new Set(['modern-ts-fullstack', 'mern']);
      const bestEligible = (evaluation.rankedStacks || []).find(([k]) => primaryProfiles.has(k));
      selectedStack = bestEligible
        ? bestEligible[0]
        : ((evaluation.rankedStacks && evaluation.rankedStacks[0] && typeof evaluation.rankedStacks[0][0] === 'string') ? evaluation.rankedStacks[0][0] : defaultProposal);
    }
    const stackMeta = PRESET_STACKS[selectedStack] || (evaluation.recommendedStack && evaluation.recommendedStack.stack) || PRESET_STACKS['modern-ts-fullstack'];

    const blueprint = this.templateRegistry
      ? this.templateRegistry.selectBlueprintForProfile(profile)
      : null;

    const specialists = this.agentRegistry
      ? this.agentRegistry.selectSpecialistsForProject({ ...profile, deploymentTarget })
      : [];

    const supportedByIsolatedProfile = ['mern', 'modern-ts-fullstack'].includes(selectedStack);

    return {
      profile,
      hardConstraints: profile.hardConstraints,
      proposedStack: defaultProposal,
      selectedStack,
      supportedByIsolatedProfile,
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

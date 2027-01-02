import crypto from 'node:crypto';
import type {
  DetectedCommand,
  NetworkMode,
  Project,
  ProjectAnalysis,
  StageStatus,
} from '../types.js';

export interface PlannedStageNode {
  id: string;
  componentId: string | null;
  name: string;
  stageType: string;
  commandDescription: string;
  dependencies: string[];
  parallelSafe: boolean;
  requiresApproval: boolean;
  command?: DetectedCommand;
  precomputedStatus?: StageStatus;
  precomputedSummary?: string;
  precomputedLogs?: string;
  precomputedNextAction?: string;
  mandatory: boolean;
}

export interface PipelinePlan {
  stages: PlannedStageNode[];
  dag: Array<{ stageId: string; componentId: string | null; stageType: string; dependencies: string[] }>;
}

export type StageFilterKey = 'install' | 'format' | 'lint' | 'typecheck' | 'build' | 'test' | 'security' | 'readiness';

/**
 * Dynamic, dependency-aware DAG PipelinePlanner driven by ApplicationProfile.
 * - Selects ONLY applicable stages for the project's actual components & architecture.
 * - Emits explicit NOT_CONFIGURED, UNAVAILABLE, NOT_APPLICABLE, or BLOCKED statuses instead of silently skipping.
 * - Parallelizes independent stages (e.g., lint/typecheck/build across independent monorepo components).
 */
export class PipelinePlanner {
  public plan(params: {
    project: Project;
    analysis: ProjectAnalysis;
    stageFilter?: StageFilterKey[];
    networkMode?: NetworkMode;
    sandboxAvailable: boolean;
  }): PipelinePlan {
    const { project, analysis, stageFilter, networkMode = 'local', sandboxAvailable } = params;
    const allow = (t: StageFilterKey) => !stageFilter || stageFilter.includes(t);
    const stages: PlannedStageNode[] = [];
    const profile = analysis.profile;

    // 1. Environment & Execution Mode Check (root node)
    let envStageId: string | null = null;
    if (allow('readiness')) {
      envStageId = crypto.randomUUID();
      stages.push({
        id: envStageId,
        componentId: null,
        name: 'Environment & Runtime Verification',
        stageType: 'env_check',
        commandDescription: `Validate ApplicationProfile, execution mode (${project.executionMode}), and network mode (${networkMode})`,
        dependencies: [],
        parallelSafe: false,
        requiresApproval: false,
        mandatory: true,
      });
    }

    const components = profile?.components ?? [];
    const rootDeps = envStageId ? [envStageId] : [];
    const allBuildAndTestIds: string[] = [];

    if (components.length > 0) {
      for (const comp of components) {
        const compCmds = analysis.detectedCommands.filter((c) => c.componentId === comp.id);
        const prefix = components.length > 1 ? `${comp.name}: ` : '';

        // 2. Runtime availability verification per component
        let runtimeStageId: string | null = null;
        if (!comp.runtimeAvailable && comp.supportStatus === 'UNAVAILABLE') {
          runtimeStageId = crypto.randomUUID();
          stages.push({
            id: runtimeStageId,
            componentId: comp.id,
            name: `${prefix}Runtime Check (${comp.runtime ?? comp.adapterId})`,
            stageType: 'runtime_check',
            commandDescription: `Verify ${comp.adapterId} toolchain on host`,
            dependencies: [...rootDeps],
            parallelSafe: true,
            requiresApproval: false,
            mandatory: true,
            precomputedStatus: 'unavailable',
            precomputedSummary: `Required runtime/toolchain for ${comp.name} is not installed on this computer.`,
            precomputedLogs: `Adapter: ${comp.adapterId}\nRuntime: ${comp.runtime ?? 'missing'}\nSetup instructions: ${comp.notes.join(' ') || 'Install required toolchain and retry.'}`,
            precomputedNextAction: comp.notes[0] || `Install the ${comp.adapterId} toolchain locally.`,
          });
        } else if (comp.supportStatus === 'DETECTED_ONLY') {
          runtimeStageId = crypto.randomUUID();
          stages.push({
            id: runtimeStageId,
            componentId: comp.id,
            name: `${prefix}Ecosystem Support Check (${comp.frameworks.join(', ')})`,
            stageType: 'runtime_check',
            commandDescription: `Check execution adapter for ${comp.adapterId}`,
            dependencies: [...rootDeps],
            parallelSafe: true,
            requiresApproval: false,
            mandatory: true,
            precomputedStatus: 'unavailable',
            precomputedSummary: `${comp.frameworks.join(', ')} is DETECTED_ONLY; build/test execution adapter is not yet verified.`,
            precomputedLogs: comp.notes.join('\n') || 'Detected manifest only.',
            precomputedNextAction: 'Run manual build/test commands locally until the Priority 2 adapter is enabled.',
          });
        }

        const baseCompDeps = runtimeStageId ? [runtimeStageId] : [...rootDeps];
        let installStageId: string | null = null;

        // 3. Optional Dependency Installation (approval-gated)
        const installCmd = compCmds.find((c) => c.stageType === 'install');
        if (installCmd && allow('install')) {
          installStageId = crypto.randomUUID();
          stages.push({
            id: installStageId,
            componentId: comp.id,
            name: installCmd.label,
            stageType: 'install',
            commandDescription: `${installCmd.command} ${installCmd.args.join(' ')}`,
            dependencies: [...baseCompDeps],
            parallelSafe: false,
            requiresApproval: true,
            command: installCmd,
            mandatory: false,
            ...(runtimeStageId
              ? {
                  precomputedStatus: 'blocked',
                  precomputedSummary: 'Blocked because required runtime is unavailable.',
                  precomputedLogs: 'Prerequisite runtime check failed/unavailable.',
                }
              : {}),
          });
        }

        const postInstallDeps = installStageId ? [installStageId] : [...baseCompDeps];

        // 4. Parallel static quality stages (format, lint, typecheck)
        for (const qType of ['format', 'lint', 'typecheck'] as const) {
          if (!allow(qType)) continue;
          const cmd = compCmds.find((c) => c.stageType === qType);
          if (!cmd) continue;
          const stId = crypto.randomUUID();
          const missingTool = cmd.runtimeAvailable === false;
          stages.push({
            id: stId,
            componentId: comp.id,
            name: cmd.label,
            stageType: qType,
            commandDescription: `${cmd.command} ${cmd.args.join(' ')}`,
            dependencies: [...postInstallDeps],
            parallelSafe: true,
            requiresApproval: false,
            command: cmd,
            mandatory: false,
            ...(missingTool
              ? {
                  precomputedStatus: 'unavailable',
                  precomputedSummary: `Tool '${cmd.requiredRuntime ?? cmd.command}' is not installed on this computer.`,
                  precomputedLogs: `Setup instructions: ${cmd.setupInstructions ?? `Install ${cmd.command}`}`,
                  precomputedNextAction: cmd.setupInstructions,
                }
              : {}),
          });
        }

        // 5. Build stage
        let buildStageId: string | null = null;
        if (allow('build')) {
          const buildCmd = compCmds.find((c) => c.stageType === 'build');
          if (buildCmd) {
            buildStageId = crypto.randomUUID();
            const missingRt = buildCmd.runtimeAvailable === false || Boolean(runtimeStageId);
            stages.push({
              id: buildStageId,
              componentId: comp.id,
              name: buildCmd.label,
              stageType: 'build',
              commandDescription: `${buildCmd.command} ${buildCmd.args.join(' ')}`,
              dependencies: [...postInstallDeps],
              parallelSafe: true,
              requiresApproval: false,
              command: buildCmd,
              mandatory: true,
              ...(missingRt
                ? {
                    precomputedStatus: runtimeStageId ? 'blocked' : 'unavailable',
                    precomputedSummary: `Cannot run build: ${buildCmd.requiredRuntime ?? comp.adapterId} toolchain is unavailable.`,
                    precomputedLogs: `Setup instructions: ${buildCmd.setupInstructions ?? comp.notes.join(' ')}`,
                    precomputedNextAction: buildCmd.setupInstructions ?? comp.notes[0],
                  }
                : {}),
            });
            allBuildAndTestIds.push(buildStageId);
          } else if (comp.kind === 'static') {
            buildStageId = crypto.randomUUID();
            stages.push({
              id: buildStageId,
              componentId: comp.id,
              name: `${prefix}Build`,
              stageType: 'build',
              commandDescription: 'Static HTML/CSS/JS — no compilation required',
              dependencies: [...postInstallDeps],
              parallelSafe: true,
              requiresApproval: false,
              mandatory: false,
              precomputedStatus: 'not_applicable',
              precomputedSummary: 'Static website requires no build step.',
              precomputedLogs: 'Static assets verified directly without compilation.',
            });
          } else if (comp.supportStatus === 'FIRST_CLASS') {
            buildStageId = crypto.randomUUID();
            stages.push({
              id: buildStageId,
              componentId: comp.id,
              name: `${prefix}Build`,
              stageType: 'build',
              commandDescription: 'No build script configured',
              dependencies: [...postInstallDeps],
              parallelSafe: true,
              requiresApproval: false,
              mandatory: comp.kind === 'frontend' || comp.kind === 'fullstack' || comp.languages.includes('TypeScript'),
              precomputedStatus: 'not_configured',
              precomputedSummary: `No build script configured for ${comp.name}.`,
              precomputedLogs: 'Add a "build" script if this component requires compilation or bundling.',
              precomputedNextAction: 'Configure a build command in your project manifest if compilation is needed.',
            });
          }
        }

        // 6. Test stage (depends on build if build exists and executes)
        if (allow('test')) {
          const testCmd = compCmds.find((c) => c.stageType === 'test');
          const testDeps = buildStageId && !stages.find((s) => s.id === buildStageId)?.precomputedStatus ? [buildStageId] : [...postInstallDeps];
          if (testCmd) {
            const stId = crypto.randomUUID();
            const missingRt = testCmd.runtimeAvailable === false || Boolean(runtimeStageId);
            stages.push({
              id: stId,
              componentId: comp.id,
              name: testCmd.label,
              stageType: 'test',
              commandDescription: `${testCmd.command} ${testCmd.args.join(' ')}`,
              dependencies: testDeps,
              parallelSafe: true,
              requiresApproval: false,
              command: testCmd,
              mandatory: true,
              ...(missingRt
                ? {
                    precomputedStatus: runtimeStageId ? 'blocked' : 'unavailable',
                    precomputedSummary: `Cannot run tests: ${testCmd.requiredRuntime ?? comp.adapterId} toolchain is unavailable.`,
                    precomputedLogs: `Setup instructions: ${testCmd.setupInstructions ?? comp.notes.join(' ')}`,
                    precomputedNextAction: testCmd.setupInstructions ?? comp.notes[0],
                  }
                : {}),
            });
            allBuildAndTestIds.push(stId);
          } else if (comp.kind === 'static') {
            stages.push({
              id: crypto.randomUUID(),
              componentId: comp.id,
              name: `${prefix}Unit Tests`,
              stageType: 'test',
              commandDescription: 'Static website — unit test runner not applicable',
              dependencies: testDeps,
              parallelSafe: true,
              requiresApproval: false,
              mandatory: false,
              precomputedStatus: 'not_applicable',
              precomputedSummary: 'No unit test runner required for static HTML website; verified via browser & security checks.',
              precomputedLogs: 'Static HTML site has no unit test suite.',
            });
          } else {
            // CRITICAL ANTI-FALSE-GREEN: Never omit missing tests silently!
            const stId = crypto.randomUUID();
            stages.push({
              id: stId,
              componentId: comp.id,
              name: `${prefix}Test Suite`,
              stageType: 'test',
              commandDescription: 'No automated test command configured',
              dependencies: testDeps,
              parallelSafe: true,
              requiresApproval: false,
              mandatory: true,
              precomputedStatus: 'not_configured',
              precomputedSummary: `No automated test suite configured for ${comp.name}; application logic was NOT verified.`,
              precomputedLogs: 'VibeCI did not detect a runnable test script (e.g. npm test, pytest, go test, cargo test).',
              precomputedNextAction: 'Add an automated test script so VibeCI can verify application logic before deployment.',
            });
            allBuildAndTestIds.push(stId);
          }
        }
      }
    } else if (allow('test')) {
      // Unknown project with zero detected components
      stages.push({
        id: crypto.randomUUID(),
        componentId: null,
        name: 'Test Suite',
        stageType: 'test',
        commandDescription: 'No project manifest or test command detected',
        dependencies: [...rootDeps],
        parallelSafe: false,
        requiresApproval: false,
        mandatory: true,
        precomputedStatus: 'not_configured',
        precomputedSummary: 'No recognized project manifest or test suite found.',
        precomputedLogs: 'Connect a project with package.json, pyproject.toml, go.mod, Cargo.toml, or index.html.',
        precomputedNextAction: 'Verify the project directory path and manifest files.',
      });
    }

    // 7. Universal Local Security Scan (can run after env_check; parallel with or after builds)
    if (allow('security')) {
      const secId = crypto.randomUUID();
      stages.push({
        id: secId,
        componentId: null,
        name: 'Security, Secret & Vulnerability Scan',
        stageType: 'security',
        commandDescription:
          networkMode === 'strict_offline'
            ? 'Local secret scan, static security rules & offline vulnerability cache'
            : 'Local secret scan, static security rules & ecosystem dependency audit',
        dependencies: [...rootDeps],
        parallelSafe: true,
        requiresApproval: false,
        mandatory: true,
      });
    }

    // Suppress unused warning while keeping sandboxAvailable available for future container-gated planning
    void sandboxAvailable;

    return {
      stages,
      dag: stages.map((s) => ({
        stageId: s.id,
        componentId: s.componentId,
        stageType: s.stageType,
        dependencies: s.dependencies,
      })),
    };
  }
}

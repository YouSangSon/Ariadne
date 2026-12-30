import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { PACKAGE_NAME, PRODUCT_NAME } from "../domain/branding.js";
import { uncheckedLine } from "../domain/impact/analysis.js";
import { failsImpactGate } from "../domain/impact/confidence.js";
import { GraphPaginationInputError, paginateGraph } from "../domain/impact/graph-pagination.js";
import type { ImpactReport } from "../domain/model.js";
import { envValue } from "../infrastructure/config/branding.js";

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const repoRoot = process.cwd();

  if (!command || asksForHelp([command, ...args])) {
    if (command === 'analyze' && parsePositionals(args).some((word) => word !== '-h')) {
      throw new Error('a help flag stands between file names; put file names after --, or ask for help without them');
    }
    printHelp();
    return;
  }

  if (command === '--version') {
    console.log((JSON.parse(readFileSync(new URL(import.meta.resolve(`${PACKAGE_NAME}/package.json`)), 'utf8')) as { version: string }).version);
    return;
  }

  if (command === 'init') {
    const { initProject } = await import('../composition/public-api.js');
    const result = await initProject({ repoRoot });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'index') {
    const { indexProject } = await import('../composition/public-api.js');
    const maxFileBytes = parseIntegerArg(args, '--max-file-bytes');
    const result = await indexProject({ repoRoot, ...(maxFileBytes === undefined ? {} : { maxFileBytes }) });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'doctor') {
    const { doctorProject, hasDoctorErrors } = await import('../composition/public-api.js');
    const report = doctorProject({ repoRoot });
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = hasDoctorErrors(report) ? 1 : 0;
    return;
  }

  if (command === 'repo-map') {
    const { buildRepoMap } = await import('../composition/public-api.js');
    const changedFiles = parseChangedFiles(args, repoRoot, 'repo-map');
    const query = parseOptionalValueArg(args, '--query');
    const budgetTokens = parseIntegerArg(args, '--budget');
    const map = await buildRepoMap({
      repoRoot,
      changedFiles,
      ...(query === undefined ? {} : { query }),
      ...(budgetTokens === undefined ? {} : { budgetTokens })
    });
    if (args.includes('--json')) {
      console.log(JSON.stringify(map, null, 2));
    } else {
      printRepoMap(map);
    }
    return;
  }

  if (command === 'ui') {
    const { startUiServer } = await import('./ui/server.js');
    const reportId = parseOptionalArg(args, '--report');
    const port = parseIntegerArg(args, '--port');
    const ui = await startUiServer({
      repoRoot,
      ...(reportId !== undefined ? { reportId } : {}),
      ...(port !== undefined ? { port } : {})
    });
    printLine(`${PRODUCT_NAME} UI: ${ui.url}`);
    await waitForShutdown(ui.close);
    return;
  }

  if (command === 'pr') {
    const [subcommand, ...prArgs] = args;
    if (subcommand === 'triage') {
      const { analyzeDiff, buildRepoMap, impactReportToSarif } = await import('../composition/public-api.js');
      const changedFiles = parseChangedFiles(prArgs, repoRoot, 'pr triage');
      const maxDepth = parseIntegerArg(prArgs, '--depth');
      const maxFanout = parseIntegerArg(prArgs, '--max-fanout');
      const failOn = parseOptionalValueArg(prArgs, '--fail-on');
      const sarifOutput = parseOptionalValueArg(prArgs, '--sarif-output') ?? '.parallax/pr-triage.sarif';
      const sarifCategory = parseOptionalValueArg(prArgs, '--sarif-category') ?? 'parallax-dependency-pr';
      const query = parseOptionalValueArg(prArgs, '--query') ?? 'package dependency manifest lockfile';
      const budgetTokens = parseIntegerArg(prArgs, '--budget');
      const report = await analyzeDiff({
        repoRoot,
        changedFiles,
        writeReport: true,
        persistReport: true,
        ...(maxDepth === undefined ? {} : { maxDepth }),
        ...(maxFanout === undefined ? {} : { maxFanout })
      });
      const outputPath = resolve(repoRoot, sarifOutput);
      await mkdir(dirname(outputPath), { recursive: true });
      await writeFile(outputPath, `${JSON.stringify(impactReportToSarif(report, {
        checkoutRoot: repoRoot,
        category: sarifCategory
      }), null, 2)}\n`);
      const map = await buildRepoMap({
        repoRoot,
        changedFiles,
        query,
        ...(maxDepth === undefined ? {} : { maxDepth }),
        ...(maxFanout === undefined ? {} : { maxFanout }),
        ...(budgetTokens === undefined ? {} : { budgetTokens })
      });
      printLine('PR triage');
      printLine(`Impact report ${report.id}`);
      printLine(`Affected files: ${report.affectedFiles.length}`);
      printLine(`SARIF: ${sarifOutput}`);
      if (report.reportPath) printLine(`Report: ${report.reportPath}`);
      for (const file of report.unchecked ?? []) printLine(uncheckedLine(file));
      printWarnings(report);
      printRepoMap(map);
      process.exitCode = impactGateExitCode(report, failOn);
      return;
    }
    throw new Error('pr requires triage');
  }

  if (command === 'import-session') {
    const { importSession } = await import('../composition/public-api.js');
    const file = parseRequiredArg(args, '--file');
    const format = parseSessionImportFormat(parseRequiredArg(args, '--format'));
    const branch = parseOptionalArg(args, '--branch');
    const agent = parseOptionalArg(args, '--agent');
    const result = await importSession({
      repoRoot,
      file,
      format,
      ...(branch !== undefined ? { branch } : {}),
      ...(agent !== undefined ? { agent } : {})
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'scip') {
    const [subcommand, ...scipArgs] = args;
    if (subcommand === 'import') {
      const { importScipJson } = await import('../composition/public-api.js');
      const file = parseRequiredArg(scipArgs, '--file');
      const result = importScipJson({ repoRoot, file });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (subcommand === 'export') {
      const { exportScipJson } = await import('../composition/public-api.js');
      const file = parseOptionalArg(scipArgs, '--file');
      const result = exportScipJson({ repoRoot });
      const json = `${JSON.stringify(result.index, null, 2)}\n`;
      if (file === undefined) {
        console.log(json.trimEnd());
      } else {
        const target = resolve(file);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, json, 'utf8');
        const { index, ...summary } = result;
        console.log(JSON.stringify({ ...summary, file }, null, 2));
      }
      return;
    }
    throw new Error('scip requires import or export');
  }

  if (command === 'workspace') {
    const [subcommand, ...workspaceArgs] = args;
    if (subcommand === 'init') {
      const { initWorkspace } = await import('../composition/public-api.js');
      const name = parseOptionalWorkspaceArg(workspaceArgs, '--name');
      const serviceName = parseOptionalWorkspaceArg(workspaceArgs, '--service');
      const result = initWorkspace({
        repoRoot,
        ...(name !== undefined ? { name } : {}),
        ...(serviceName !== undefined ? { serviceName } : {}),
        ...(workspaceArgs.includes('--force') ? { force: true } : {})
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (subcommand === 'add-repo') {
      const { addWorkspaceRepo } = await import('../composition/public-api.js');
      const localPath = workspaceArgs[0];
      if (!localPath || localPath.startsWith('--')) {
        throw new Error('workspace add-repo requires <path>');
      }
      const workspaceName = parseOptionalWorkspaceArg(workspaceArgs, '--name');
      const serviceName = parseOptionalWorkspaceArg(workspaceArgs, '--service');
      const remoteUrl = parseOptionalWorkspaceArg(workspaceArgs, '--remote');
      const result = addWorkspaceRepo({
        repoRoot,
        localPath,
        ...(workspaceName !== undefined ? { workspaceName } : {}),
        ...(serviceName !== undefined ? { serviceName } : {}),
        ...(remoteUrl !== undefined ? { remoteUrl } : {})
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (subcommand === 'discover-packages') {
      const { discoverWorkspacePackages } = await import('../composition/public-api.js');
      const workspaceName = parseOptionalWorkspaceArg(workspaceArgs, '--name');
      const result = discoverWorkspacePackages({
        repoRoot,
        ...(workspaceName !== undefined ? { workspaceName } : {})
      });
      if (workspaceArgs.includes('--json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        printLine(`Workspace ${result.workspace.name} package discovery: ${result.packages.length} package(s)`);
        printLine(`Sources: ${result.sources.join(', ') || '(none)'}`);
        for (const member of result.packages) {
          printLine(`  ${member.relativePath} (${member.serviceName})`);
        }
      }
      return;
    }
    if (subcommand === 'list') {
      const { listWorkspaces } = await import('../composition/public-api.js');
      const name = parseOptionalWorkspaceArg(workspaceArgs, '--name');
      const result = listWorkspaces({
        repoRoot,
        ...(name !== undefined ? { name } : {})
      });
      if (workspaceArgs.includes('--json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        for (const workspace of result.workspaces) {
          printLine(workspace.name);
          for (const repo of workspace.repos) {
            const label = repo.serviceName ? ` (${repo.serviceName})` : '';
            printLine(`  ${repo.localPath}${label}`);
          }
        }
      }
      return;
    }
    if (subcommand === 'resolve-contracts') {
      const { resolveCrossRepoContracts } = await import('../composition/public-api.js');
      const name = parseOptionalWorkspaceArg(workspaceArgs, '--name');
      const result = resolveCrossRepoContracts({
        repoRoot,
        ...(name !== undefined ? { workspaceName: name } : {})
      });
      if (workspaceArgs.includes('--json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        printLine(`Resolved cross-repo contract links: ${result.links.length}`);
        for (const link of result.links) {
          printLine(`${link.consumerService}:${link.consumerPath} -> ${link.providerService}:${link.httpMethod} ${link.routePath}`);
        }
        for (const warning of result.warnings) {
          printErrorLine(`warning: ${warning}`);
        }
      }
      return;
    }
    if (subcommand === 'contract-diff') {
      const { analyzeContractDiff } = await import('../composition/public-api.js');
      const name = parseOptionalWorkspaceArg(workspaceArgs, '--name');
      const providerServiceName = parseOptionalWorkspaceArg(workspaceArgs, '--provider');
      const providerRepoPath = parseOptionalWorkspaceArg(workspaceArgs, '--provider-path');
      const contractPath = parseRequiredArg(workspaceArgs, '--contract');
      const result = analyzeContractDiff({
        repoRoot,
        contractPath,
        ...(name !== undefined ? { workspaceName: name } : {}),
        ...(providerServiceName !== undefined ? { providerServiceName } : {}),
        ...(providerRepoPath !== undefined ? { providerRepoPath } : {})
      });
      if (workspaceArgs.includes('--json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        printLine(`Contract diff: ${result.summary.classification}`);
        printLine(`Breaking changes: ${result.summary.breakingChangeCount}`);
        printLine(`Impacted consumers: ${result.summary.impactedConsumerCount}`);
        for (const change of result.changes) {
          const endpoint = change.httpMethod && change.routePath ? ` ${change.httpMethod} ${change.routePath}` : '';
          printLine(`${change.classification}: ${change.kind}${endpoint}`);
        }
        for (const consumer of result.impactedConsumers) {
          const topology = formatEventTopology(consumer.eventTopology);
          printLine(
            `consumer: ${consumer.consumerService}:${consumer.consumerPath} -> ${consumer.providerService}:${consumer.httpMethod} ${consumer.routePath}${topology ? ` [topology: ${topology}]` : ''}`
          );
        }
        for (const warning of result.warnings) {
          printErrorLine(`warning: ${warning}`);
        }
      }
      return;
    }
    if (subcommand === 'verify') {
      const { verifyCrossRepoLinks } = await import('../composition/public-api.js');
      const name = parseOptionalWorkspaceArg(workspaceArgs, '--name');
      const result = verifyCrossRepoLinks({
        repoRoot,
        ...(name !== undefined ? { workspaceName: name } : {})
      });
      if (workspaceArgs.includes('--json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        printLine(`Workspace ${result.workspace.name} cross-repo links: ${result.summary.passed ? 'passed' : 'failed'}`);
        printLine(`Links: ${result.summary.totalLinks} total, ${result.summary.consumesLinks} consumes, ${result.summary.breakingLinks} breaking`);
        printLine(`Malformed links: ${result.summary.malformedLinks}`);
        printLine(`Stale workspace links: ${result.summary.staleWorkspaceLinks}`);
        printLine(`Orphan breaking links: ${result.summary.orphanBreakingLinks}`);
        for (const diagnostic of [
          ...result.diagnostics.malformedLinks,
          ...result.diagnostics.staleWorkspaceLinks,
          ...result.diagnostics.orphanBreakingLinks
        ]) {
          printLine(`diagnostic: ${diagnostic.id}: ${diagnostic.message}`);
        }
      }
      process.exitCode = result.summary.passed ? 0 : 1;
      return;
    }
    if (subcommand === 'consumers') {
      const { consumersOf } = await import('../composition/public-api.js');
      const name = parseOptionalWorkspaceArg(workspaceArgs, '--name');
      const providerServiceName = parseRequiredArg(workspaceArgs, '--provider');
      const providerContractPath = parseOptionalWorkspaceArg(workspaceArgs, '--contract');
      const method = parseOptionalWorkspaceArg(workspaceArgs, '--method');
      const routePath = parseOptionalWorkspaceArg(workspaceArgs, '--path');
      const result = consumersOf({
        repoRoot,
        providerServiceName,
        ...(name !== undefined ? { workspaceName: name } : {}),
        ...(providerContractPath !== undefined ? { providerContractPath } : {}),
        ...(method !== undefined ? { method } : {}),
        ...(routePath !== undefined ? { routePath } : {})
      });
      if (workspaceArgs.includes('--json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        for (const consumer of result.consumers) {
          printLine(`${consumer.consumerService}:${consumer.consumerPath} -> ${consumer.providerService}:${consumer.httpMethod} ${consumer.routePath} (${consumer.providerContractPath})`);
        }
        for (const warning of result.warnings) printErrorLine(`warning: ${warning}`);
      }
      return;
    }
    if (subcommand === 'providers') {
      const { providersFor } = await import('../composition/public-api.js');
      const name = parseOptionalWorkspaceArg(workspaceArgs, '--name');
      const consumerServiceName = parseRequiredArg(workspaceArgs, '--consumer');
      const consumerPath = parseOptionalWorkspaceArg(workspaceArgs, '--file');
      const result = providersFor({
        repoRoot,
        consumerServiceName,
        ...(name !== undefined ? { workspaceName: name } : {}),
        ...(consumerPath !== undefined ? { consumerPath } : {})
      });
      if (workspaceArgs.includes('--json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        for (const provider of result.providers) {
          printLine(`${provider.consumerService}:${provider.consumerPath} <- ${provider.providerService}:${provider.httpMethod} ${provider.routePath} (${provider.providerContractPath})`);
        }
        for (const warning of result.warnings) printErrorLine(`warning: ${warning}`);
      }
      return;
    }
    throw new Error('workspace requires init, add-repo, discover-packages, list, resolve-contracts, contract-diff, verify, consumers, or providers');
  }

  if (command === 'analyze') {
    const { analyzeDiff, impactReportToSarif } = await import('../composition/public-api.js');
    const json = args.includes('--json');
    const sarifOutput = parseOptionalValueArg(args, '--sarif-output');
    if (json && sarifOutput !== undefined) {
      throw new Error('analyze --json cannot be used with --sarif-output');
    }
    const sarifCategory = parseOptionalValueArg(args, '--sarif-category');
    const changedFiles = parseChangedFiles(args, repoRoot);
    const maxDepth = parseIntegerArg(args, '--depth');
    const maxFanout = parseIntegerArg(args, '--max-fanout');
    const failOn = parseOptionalValueArg(args, '--fail-on');
    const report = await analyzeDiff({
      repoRoot,
      changedFiles,
      writeReport: !json,
      persistReport: !json,
      ...(maxDepth === undefined ? {} : { maxDepth }),
      ...(maxFanout === undefined ? {} : { maxFanout })
    });
    if (sarifOutput !== undefined) {
      const outputPath = resolve(repoRoot, sarifOutput);
      await mkdir(dirname(outputPath), { recursive: true });
      const sarif = impactReportToSarif(report, {
        checkoutRoot: repoRoot,
        ...(sarifCategory !== undefined ? { category: sarifCategory } : {})
      });
      await writeFile(outputPath, `${JSON.stringify(sarif, null, 2)}\n`);
    }
    if (json) {
      console.log(JSON.stringify(report, null, 2));
      for (const file of report.unchecked ?? []) printErrorLine(uncheckedLine(file));
    } else {
      printLine(`Impact report ${report.id}`);
      printLine(`Affected files: ${report.affectedFiles.length}`);
      if (sarifOutput !== undefined) printLine(`SARIF: ${sarifOutput}`);
      if (report.reportPath) printLine(`Report: ${report.reportPath}`);
      for (const file of report.unchecked ?? []) printLine(uncheckedLine(file));
    }
    printWarnings(report);
    process.exitCode = impactGateExitCode(report, failOn);
    return;
  }

  if (command === 'graph' && args[0] === 'export') {
    const { exportImpactGraph } = await import('../composition/graph.js');
    const reportId = parseRequiredArg(args, '--report');
    const format = parseGraphFormat(args);
    const limit = parseOptionalValueArg(args, '--limit');
    const cursor = parseOptionalValueArg(args, '--cursor');
    const requirePagination = limit !== undefined || cursor !== undefined;
    const graph = await exportImpactGraph({
      repoRoot,
      reportId,
      format
    });
    if (graph.format === 'json' && requirePagination) {
      try {
        console.log(JSON.stringify(
          paginateGraph(graph, { limit: limit ?? null, cursor: cursor ?? null, requirePagination: true }),
          null,
          2
        ));
      } catch (error) {
        if (error instanceof GraphPaginationInputError) throw error;
        throw error;
      }
      return;
    }
    if (requirePagination) {
      throw new Error('graph export --limit/--cursor require --format json');
    }
    console.log(graph.rendered);
    return;
  }

  if (command === 'mcp' && args[0] === 'serve') {
    const { serveMcp } = await import('./mcp/server.js');
    await serveMcp({ repoRoot });
    return;
  }

  if (command === 'remember' || command === 'retract') {
    const { rememberOnRepo } = await import('../composition/public-api.js');
    const entity = parseRequiredArg(args, '--entity');
    const attribute = parseRequiredArg(args, '--attribute');
    const value = parseAgentMemoryValue(parseRequiredArg(args, '--value'));
    const branch = parseOptionalArg(args, '--branch');
    const agent = parseOptionalArg(args, '--agent');
    const opFlag = parseOptionalArg(args, '--op');
    if (opFlag !== undefined && opFlag !== 'assert' && opFlag !== 'retract') {
      throw new Error(`invalid --op: ${opFlag} (expected assert or retract)`);
    }
    const op = command === 'retract' ? 'retract' : opFlag ?? 'assert';
    const evidenceRaw = parseOptionalArg(args, '--evidence-fact-ids');
    const evidenceFactIds = evidenceRaw
      ? evidenceRaw.split(',').map((item) => item.trim()).filter(Boolean)
      : undefined;
    const supersedesRaw = parseOptionalArg(args, '--supersedes-fact-ids');
    const supersedesFactIds = supersedesRaw
      ? supersedesRaw.split(',').map((item) => item.trim()).filter(Boolean)
      : undefined;
    const result = await rememberOnRepo(repoRoot, {
      entity,
      attribute,
      value: value as never,
      op,
      ...(branch !== undefined ? { branch } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(evidenceFactIds !== undefined ? { evidenceFactIds } : {}),
      ...(supersedesFactIds !== undefined ? { supersedesFactIds } : {})
    });
    if (result.warning !== undefined) printErrorLine(`Warning: ${result.warning}`);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'forget') {
    const { forget, withAgentMemoryDb } = await import('../composition/local-memory.js');
    // This cannot be undone, so a misspelled --dry-run must stop it.
    const { values } = parseArgs({ args, options: { 'fact-id': { type: 'string', multiple: true }, 'dry-run': { type: 'boolean', default: false } } });
    const [factId, ...others] = values['fact-id'] ?? [];
    if (!factId || others.length > 0) throw new Error('forget needs exactly one --fact-id <id>');
    const dryRun = values['dry-run'];
    const result = withAgentMemoryDb(repoRoot, dryRun, (db) => forget(db, { factId, dryRun }));
    for (const warning of result.warnings) printErrorLine(`Warning: ${warning}`);
    console.log(JSON.stringify(result, null, 2));
    if (result.warnings.length > 0) process.exitCode = 1;
    return;
  }

  if (command === 'recall') {
    const { recallOnRepo } = await import('../composition/public-api.js');
    const query = parseOptionalArg(args, '--query');
    const entity = parseOptionalArg(args, '--entity');
    const attribute = parseOptionalArg(args, '--attribute');
    const branch = parseOptionalArg(args, '--branch');
    const k = parseIntegerArg(args, '--k');
    const asOfTx = parseOptionalArg(args, '--as-of-tx');
    const currentOnly = args.includes('--current-only') ? true : undefined;
    const semantic = args.includes('--semantic') ? true : undefined;
    const result = await recallOnRepo(repoRoot, {
      ...(query !== undefined ? { query } : {}),
      ...(entity !== undefined ? { entity } : {}),
      ...(attribute !== undefined ? { attribute } : {}),
      ...(branch !== undefined ? { branch } : {}),
      ...(k !== undefined ? { k } : {}),
      ...(asOfTx !== undefined ? { asOfTx } : {}),
      ...(currentOnly !== undefined ? { currentOnly } : {}),
      ...(semantic !== undefined ? { semantic } : {})
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'branch') {
    const abandonName = parseOptionalArg(args, '--abandon');
    if (abandonName !== undefined) {
      const { abandonBranch, withAgentMemoryDb } = await import('../composition/public-api.js');
      const result = withAgentMemoryDb(repoRoot, false, (db) =>
        abandonBranch(db, { name: abandonName })
      );
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const restoreName = parseOptionalArg(args, '--restore');
    if (restoreName !== undefined) {
      const { restoreBranch, withAgentMemoryDb } = await import('../composition/public-api.js');
      const result = withAgentMemoryDb(repoRoot, false, (db) =>
        restoreBranch(db, { name: restoreName })
      );
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const { createBranch, withAgentMemoryDb } = await import('../composition/public-api.js');
    const name = parseRequiredArg(args, '--name');
    const from = parseOptionalArg(args, '--from');
    const result = withAgentMemoryDb(repoRoot, false, (db) =>
      createBranch(db, {
        name,
        ...(from !== undefined ? { from } : {})
      })
    );
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'profile') {
    const { profileEntity } = await import('../composition/public-api.js');
    const entity = parseRequiredArg(args, '--entity');
    const branch = parseOptionalArg(args, '--branch');
    const k = parseIntegerArg(args, '--k');
    const asOfTx = parseOptionalArg(args, '--as-of-tx');
    const result = await profileEntity(repoRoot, {
      entity,
      ...(branch !== undefined ? { branch } : {}),
      ...(k !== undefined ? { k } : {}),
      ...(asOfTx !== undefined ? { asOfTx } : {})
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'reindex-vec') {
    const { reindexVecOnRepo } = await import('../composition/public-api.js');
    const model = parseOptionalArg(args, '--model');
    const result = reindexVecOnRepo(repoRoot, {
      ...(model !== undefined ? { model } : {})
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'gc-branches') {
    const { gcBranches, withAgentMemoryDb } = await import('../composition/public-api.js');
    const dryRun = args.includes('--dry-run') ? true : undefined;
    const maxAgeRaw = parseOptionalArg(args, '--max-age');
    let maxAgeDays: number | undefined;
    if (maxAgeRaw !== undefined) {
      const parsed = Number.parseInt(maxAgeRaw, 10);
      if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== maxAgeRaw) {
        throw new Error(`gc-branches --max-age must be a non-negative integer; got '${maxAgeRaw}'`);
      }
      maxAgeDays = parsed;
    }
    const result = withAgentMemoryDb(repoRoot, false, (db) =>
      gcBranches(db, {
        ...(dryRun !== undefined ? { dryRun } : {}),
        ...(maxAgeDays !== undefined ? { maxAgeDays } : {})
      })
    );
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'reflect') {
    if (args.includes('--repair')) {
      const { repairReflections } = await import('../composition/public-api.js');
      const branch = parseOptionalArg(args, '--branch');
      const dryRun = args.includes('--dry-run') ? true : undefined;
      const result = await repairReflections(repoRoot, {
        ...(branch !== undefined ? { branch } : {}),
        ...(dryRun !== undefined ? { dryRun } : {})
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const { reflectFacts } = await import('../composition/public-api.js');
    const branch = parseOptionalArg(args, '--branch');
    const olderThanDays = parseIntegerArg(args, '--older-than-days');
    const maxCalls = parseIntegerArg(args, '--max-calls');
    const entity = parseOptionalArg(args, '--entity');
    const agent = parseOptionalArg(args, '--agent');
    const model = parseOptionalArg(args, '--model');
    const dryRun = args.includes('--dry-run') ? true : undefined;
    const previousEnv = envValue('REFLECTION_MODEL');
    if (model !== undefined) {
      process.env.PARALLAX_REFLECTION_MODEL = model;
    }
    try {
      const result = await reflectFacts(repoRoot, {
        ...(branch !== undefined ? { branch } : {}),
        ...(olderThanDays !== undefined ? { olderThanDays } : {}),
        ...(maxCalls !== undefined ? { maxCalls } : {}),
        ...(entity !== undefined ? { entity } : {}),
        ...(agent !== undefined ? { agent } : {}),
        ...(dryRun !== undefined ? { dryRun } : {})
      });
      console.log(JSON.stringify(result, null, 2));
    } finally {
      if (model !== undefined) {
        if (previousEnv === undefined) {
          delete process.env.PARALLAX_REFLECTION_MODEL;
        } else {
          process.env.PARALLAX_REFLECTION_MODEL = previousEnv;
        }
      }
    }
    return;
  }

  if (command === 'reembed') {
    const { reembedFacts } = await import('../composition/public-api.js');
    const model = parseOptionalArg(args, '--model');
    const all = args.includes('--all') ? true : undefined;
    const result = await reembedFacts(repoRoot, {
      ...(model !== undefined ? { model } : {}),
      ...(all !== undefined ? { all } : {})
    });
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'merge') {
    const { mergeBranches, withAgentMemoryDb } = await import('../composition/public-api.js');
    const target = parseRequiredArg(args, '--target');
    const source = parseRequiredArg(args, '--source');
    const agent = parseOptionalArg(args, '--agent');
    const result = withAgentMemoryDb(repoRoot, false, (db) =>
      mergeBranches(db, {
        target,
        source,
        ...(agent !== undefined ? { agent } : {})
      })
    );
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'trace') {
    const { trace, withAgentMemoryDb } = await import('../composition/public-api.js');
    const factId = parseRequiredArg(args, '--fact-id');
    const depth = parseIntegerArg(args, '--depth');
    const result = withAgentMemoryDb(repoRoot, true, (db) =>
      trace(db, {
        factId,
        ...(depth !== undefined ? { depth } : {})
      })
    );
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'install-agent') {
    const { existsSync, readFileSync } = await import('node:fs');
    const {
      addParallaxMcpServer,
      installCopilotAgentPackage,
      installParallaxMcp,
      planCopilotAgentPackage
    } = await import('../composition/public-api.js');
    const name = parseOptionalArg(args, '--name');
    const commandOverride = parseOptionalArg(args, '--command');
    const options = {
      ...(name ? { name } : {}),
      ...(commandOverride ? { command: commandOverride } : {})
    };
    if (args.includes('--copilot-package')) {
      const target = resolve(repoRoot, parseRequiredArg(args, '--target'));
      const config = parseOptionalArg(args, '--config');
      const packageOptions = {
        targetRepo: target,
        ...(config !== undefined ? { config } : {}),
        ...(args.includes('--force') ? { force: true } : {}),
        ...options
      };
      const plan = args.includes('--dry-run')
        ? planCopilotAgentPackage(packageOptions)
        : installCopilotAgentPackage(packageOptions);
      console.log(JSON.stringify({
        targetRepo: plan.targetRepo,
        files: plan.files.map((file) => ({ path: file.path, action: file.action }))
      }, null, 2));
      return;
    }

    const configPath = resolve(repoRoot, parseOptionalArg(args, '--config') ?? '.mcp.json');
    if (args.includes('--dry-run')) {
      const existing = existsSync(configPath)
        ? (JSON.parse(readFileSync(configPath, 'utf8') || '{}') as Record<string, unknown>)
        : undefined;
      console.log(JSON.stringify(addParallaxMcpServer(existing, options), null, 2));
      return;
    }
    const result = installParallaxMcp(configPath, options);
    console.log(JSON.stringify({ path: result.path, created: result.created }, null, 2));
    return;
  }

  if (command === 'install-hook') {
    const {
      installParallaxGitHooks,
      planParallaxGitHooks
    } = await import('../composition/public-api.js');
    const hook = parseOptionalArg(args, '--hook') ?? 'pre-commit';
    const failOn = parseOptionalValueArg(args, '--fail-on');
    const commandOverride = parseOptionalArg(args, '--command');
    const options = {
      repoRoot,
      hooks: parseHookNames(hook),
      ...(failOn !== undefined ? { failOn } : {}),
      ...(commandOverride !== undefined ? { command: commandOverride } : {}),
      ...(args.includes('--force') ? { force: true } : {})
    };
    const plan = args.includes('--dry-run')
      ? planParallaxGitHooks(options)
      : installParallaxGitHooks(options);
    console.log(JSON.stringify({
      repoRoot: plan.repoRoot,
      hooks: plan.hooks.map((planned) => ({
        hook: planned.hook,
        path: planned.path,
        action: planned.action
      }))
    }, null, 2));
    return;
  }

  if (command === 'query') {
    const { executeGraphQuery } = await import('../composition/public-api.js');
    const cypher = parsePositionals(args).join(' ') || parseOptionalArg(args, '--query');
    if (!cypher) {
      throw new Error("query requires a Cypher string, e.g. parallax query \"MATCH (a)-[r]->(b) RETURN a.path, b.path LIMIT 20\"");
    }
    const result = executeGraphQuery(repoRoot, cypher);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (command === 'ingest-traces') {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const { ingestTraces, parseTraceInput } = await import('../composition/public-api.js');
    const file = parseRequiredArg(args, '--file');
    const raw = JSON.parse(readFileSync(resolve(repoRoot, file), 'utf8')) as unknown;
    const edges = parseTraceInput(raw);
    const summary = ingestTraces(repoRoot, edges);
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  throw new Error(`unknown command: ${command}`);
}

// Names from the repository are not trusted. In a CI log `::` at the start of a line and `##[` or `##vso[` anywhere
// are commands, a line break starts a new line, and control characters change what a terminal shows.
function printable(line: string): string {
  return line
    .replace(/[\0-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replace(/^(\s*):(?=:)/, '$1\\u003a')
    .replace(/##(?=\[|vso\[)/gi, '#\\u0023');
}

function printLine(line: string): void {
  console.log(printable(line));
}

function printErrorLine(line: string): void {
  console.error(printable(line));
}

function parseChangedFiles(args: string[], repoRoot: string, commandName = 'analyze'): string[] {
  const index = args.indexOf('--changed');
  if (index >= 0 && args[index + 1]) {
    return args[index + 1]!.split(',').map((item) => item.trim()).filter(Boolean);
  }
  const changedFrom = parseOptionalArg(args, '--changed-from');
  if (changedFrom) return splitNul(readFileSync(changedFrom, 'utf8'));
  const base = parseOptionalArg(args, '--base');
  const head = parseOptionalArg(args, '--head');
  if (base?.startsWith('-') || head?.startsWith('-')) throw new Error(`${commandName} --base and --head must be a Git ref`);
  if (base) {
    // -z keeps non-ASCII names unquoted; --no-renames also lists the old name of a renamed file.
    const diffArgs = ['diff', '--name-only', '-z', '--no-renames', '--relative', `${base}...${head ?? 'HEAD'}`];
    try {
      return splitNul(execFileSync('git', diffArgs, { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
    } catch (error: unknown) {
      throw new Error(missingHistoryMessage(repoRoot, base, head ?? 'HEAD') ?? (error instanceof Error ? error.message : String(error)), { cause: error });
    }
  }
  if (head) {
    throw new Error(`${commandName} --head requires --base`);
  }
  const positional = parsePositionals(args);
  if (positional.length > 0) return positional;
  throw new Error(`${commandName} requires --changed <file[,file]>, --changed-from <file>, or --base <ref> [--head <ref>]`);
}

/** Says which commit `git diff base...head` lacks, or nothing when the history is complete. */
function missingHistoryMessage(repoRoot: string, base: string, head: string): string | undefined {
  const git = (...args: string[]) => spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  if (git('rev-parse', '--git-dir').status !== 0) return undefined;
  const missing = [base, head].filter((ref) => git('rev-parse', '--verify', '--quiet', `${ref}^{commit}`).status !== 0);
  if (missing.length === 0 && git('merge-base', base, head).status !== 1) return undefined;
  const problem = missing.length > 0
    ? `This Git clone does not have the commit ${missing.join(' or ')}.`
    : `This Git clone has no common commit of ${base} and ${head}.`;
  return `${problem} A CI checkout often fetches only the newest commit. With actions/checkout set fetch-depth: 0; in other clones run git fetch --unshallow, or fetch the missing branch.`;
}

function splitNul(value: string): string[] {
  return [...new Set(value.split('\0').filter(Boolean))];
}

function printWarnings(report: Pick<ImpactReport, 'warnings'>): void {
  let cycles = 0;
  for (const warning of report.warnings ?? []) {
    if (/^(?:impact unknown|not checked): /.test(warning)) continue; // These files have lines of their own.
    // Cycles hide nothing, and there can be hundreds of them.
    if (warning.startsWith('cycle avoided: ') && ++cycles > 1) continue;
    printErrorLine(`warning: ${warning}`);
  }
  if (cycles > 1) printErrorLine(`warning: ${cycles - 1} more cycle${cycles === 2 ? '' : 's'} avoided; the report lists them`);
}

function impactGateExitCode(report: Pick<ImpactReport, 'affectedFiles' | 'unchecked'>, failOn: string | undefined): number {
  if (failsImpactGate(report.affectedFiles.map((file) => file.confidence), failOn)) return 1;
  if (failOn === 'none' || !report.unchecked?.some((file) => file.blocksGate)) return 0;
  printErrorLine(`Run \`${PACKAGE_NAME} index\` after fixing the files reported as "Impact unknown". Use --fail-on none to only report.`);
  return 1;
}

function printRepoMap(map: {
  indexRunId: number;
  budget: { estimatedTokens: number; requestedTokens: number; truncated: boolean };
  changedFiles: string[];
  changedRoots: string[];
  affectedFiles: Array<{ path: string; confidence: string; reason: string }>;
  tests: Array<{ path: string; confidence: string; reason: string }>;
  docs: Array<{ path: string; confidence: string; reason: string }>;
  config: Array<{ path: string; confidence: string; reason: string }>;
  workArtifacts: Array<{ path: string; confidence: string; reason: string }>;
  evidenceRefs: Array<{ file: string; kind: string; confidence: string; resourceUri?: string }>;
  verificationActions: Array<{ display: string; confidence: string }>;
  verificationPlan: {
    groups: Array<{
      rank: number;
      display: string;
      confidence: string;
      packageRoot: string;
      targetPaths: string[];
      coveredChangedFiles: string[];
      coveredAffectedFiles: string[];
      omittedTargetCount: number;
    }>;
    omittedCounts: { groups: number; targetPaths: number };
  };
  resources: { coverage: string; entities: string[]; evidence: string[] };
  query?: string;
  queryMatches?: Array<{ resourceUri: string; score?: number; entity?: { displayName?: string; path?: string; id?: string } }>;
  confidence: { overall: string; provenance: string[]; knownGaps: string[] };
  omittedCounts: Record<string, number>;
}): void {
  printLine(`Repo map for index run ${map.indexRunId}`);
  printLine(`Budget: ${map.budget.estimatedTokens}/${map.budget.requestedTokens} estimated tokens${map.budget.truncated ? ' (truncated)' : ''}`);
  printLine(`Changed roots: ${map.changedRoots.join(', ') || '(none)'}`);
  printLine(`Changed files: ${map.changedFiles.join(', ')}`);
  printRepoMapSection('Affected files', map.affectedFiles);
  printRepoMapSection('Tests', map.tests);
  printRepoMapSection('Docs', map.docs);
  printRepoMapSection('Config', map.config);
  printRepoMapSection('Work artifacts', map.workArtifacts);
  if (map.evidenceRefs.length > 0) {
    printLine('Evidence refs:');
    for (const item of map.evidenceRefs) {
      printLine(`  - ${item.file} [${item.kind}, ${item.confidence}]${item.resourceUri ? ` ${item.resourceUri}` : ''}`);
    }
  }
  if (map.verificationActions.length > 0) {
    printLine('Verification actions:');
    for (const action of map.verificationActions) {
      printLine(`  - ${action.display} [${action.confidence}]`);
    }
  }
  if (map.verificationPlan.groups.length > 0) {
    printLine('Verification plan:');
    for (const group of map.verificationPlan.groups) {
      printLine(`  ${group.rank}. ${group.display} [${group.confidence}] package ${group.packageRoot}`);
      if (group.coveredChangedFiles.length > 0) {
        printLine(`     changed: ${group.coveredChangedFiles.join(', ')}`);
      }
      if (group.targetPaths.length > 0) {
        printLine(`     targets: ${group.targetPaths.join(', ')}`);
      }
      if (group.coveredAffectedFiles.length > 0) {
        printLine(`     covers: ${group.coveredAffectedFiles.slice(0, 5).join(', ')}${group.coveredAffectedFiles.length > 5 ? ', ...' : ''}`);
      }
      if (group.omittedTargetCount > 0) {
        printLine(`     omitted: ${group.omittedTargetCount} path(s)`);
      }
    }
  }
  if (map.query && map.queryMatches && map.queryMatches.length > 0) {
    printLine(`Query matches for "${map.query}":`);
    for (const match of map.queryMatches.slice(0, 5)) {
      const label = match.entity?.displayName ?? match.entity?.path ?? match.entity?.id ?? match.resourceUri;
      printLine(`  - ${label}${match.score === undefined ? '' : ` (${match.score.toFixed(3)})`} ${match.resourceUri}`);
    }
  }
  printLine(`Resources: ${map.resources.entities.length} entities, ${map.resources.evidence.length} evidence refs, coverage ${map.resources.coverage}`);
  for (const uri of [...map.resources.entities.slice(0, 3), ...map.resources.evidence.slice(0, 3)]) {
    printLine(`  - ${uri}`);
  }
  printLine(`Confidence: ${map.confidence.overall}`);
  for (const item of map.confidence.provenance.slice(0, 4)) {
    printLine(`  - ${item}`);
  }
  if (map.confidence.knownGaps.length > 0) {
    printLine(`Known gaps: ${map.confidence.knownGaps.join('; ')}`);
  }
  const omitted = Object.entries(map.omittedCounts).filter(([, count]) => count > 0);
  if (omitted.length > 0) {
    printLine(`Omitted: ${omitted.map(([key, count]) => `${key}=${count}`).join(', ')}`);
  }
}

function printRepoMapSection(
  label: string,
  items: Array<{ path: string; confidence: string; reason: string }>
): void {
  if (items.length === 0) return;
  printLine(`${label}:`);
  for (const item of items) {
    printLine(`  - ${item.path} [${item.confidence}] ${item.reason}`);
  }
}

function formatEventTopology(topology: {
  providerAction: string;
  counterpartyRole: 'consumer' | 'producer' | 'unknown';
  pattern: string;
} | undefined): string | undefined {
  if (topology === undefined) return undefined;
  return `${topology.providerAction} -> ${topology.counterpartyRole} via ${topology.pattern}`;
}

function parseRequiredArg(args: string[], name: string): string {
  const index = args.indexOf(name);
  if (index < 0) {
    throw new Error(`missing required ${name}`);
  }
  const value = args[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`missing value for ${name}`);
  }
  return value;
}

function parseOptionalArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index >= 0 && args[index + 1]) return args[index + 1]!;
  return undefined;
}

function parseOptionalValueArg(args: string[], name: string): string | undefined {
  let parsed: string | undefined;
  for (let index = 0; index < args.length; index++) {
    if (args[index] !== name) continue;
    const value = args[index + 1];
    if (!value || value.startsWith('--')) {
      throw new Error(`missing value for ${name}`);
    }
    parsed ??= value;
  }
  return parsed;
}

function parseOptionalWorkspaceArg(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (!value || value.startsWith('--')) {
    throw new Error(`missing value for ${name}`);
  }
  return value;
}

function parseIntegerArg(args: string[], name: string): number | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1] ?? '';
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== value) {
    throw new Error(`${name} must be a non-negative integer; got '${value}'`);
  }
  return parsed;
}

const VALUE_FLAGS = new Set([
  '--changed', '--base', '--head', '--depth', '--max-fanout', '--max-file-bytes',
  '--sarif-output', '--sarif-category', '--fail-on',
  '--report', '--format', '--file', '--port', '--service', '--remote',
  '--provider', '--provider-path', '--contract', '--method', '--path', '--consumer',
  '--entity', '--attribute', '--value', '--branch', '--agent', '--evidence-fact-ids', '--supersedes-fact-ids',
  '--name', '--from', '--fact-id', '--k', '--op', '--as-of-tx',
  '--target', '--source', '--query', '--model', '--budget', '--hook', '--command', '--config',
  '--older-than-days', '--max-calls', '--changed-from', '--abandon', '--restore', '--max-age', '--limit', '--cursor'
]);

/** A help flag right after an option that takes a value is that value, not a request for help. */
function asksForHelp(words: string[]): boolean {
  const end = words.indexOf('--');
  return (end < 0 ? words : words.slice(0, end))
    .some((word, index) => (word === '--help' || word === '-h') && !VALUE_FLAGS.has(words[index - 1] ?? ''));
}

function parsePositionals(args: string[]): string[] {
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (VALUE_FLAGS.has(arg)) {
      index++;
      continue;
    }
    if (!arg.startsWith('--')) positionals.push(arg);
  }
  return positionals;
}

function parseHookNames(raw: string): Array<'pre-commit' | 'pre-push'> {
  if (raw === 'all') return ['pre-commit', 'pre-push'];
  if (raw === 'pre-commit' || raw === 'pre-push') return [raw];
  throw new Error('install-hook --hook must be pre-commit, pre-push, or all');
}

function parseGraphFormat(args: string[]): 'json' | 'mermaid' | 'dot' {
  const index = args.indexOf('--format');
  const value = index >= 0 ? args[index + 1] : undefined;
  if (!value || value === 'mermaid') return 'mermaid';
  if (value === 'json') return 'json';
  if (value === 'dot') return 'dot';
  throw new Error('graph export --format must be mermaid, json, or dot');
}

function printHelp(): void {
  console.log(`${PACKAGE_NAME}

Use --help or -h anywhere in a command. Help prints this summary without running the command.
Use --version to print the version.

Commands:
  ${PACKAGE_NAME} init
  ${PACKAGE_NAME} index [--max-file-bytes 1000000]
  ${PACKAGE_NAME} doctor
  ${PACKAGE_NAME} repo-map --changed <file[,file]> [--query <text>] [--budget <tokens>] [--json]
  ${PACKAGE_NAME} pr triage --base <ref> [--head <ref>] [--fail-on <level>]
                         [--sarif-output .parallax/pr-triage.sarif] [--query <text>] [--budget <tokens>]
  ${PACKAGE_NAME} ui [--report <id>] [--port <n>]
  ${PACKAGE_NAME} import-session --file <path> --format codex|claude [--branch <name>]
  ${PACKAGE_NAME} scip import --file <index.scip|index.scip.json>
  ${PACKAGE_NAME} scip export [--file <index.scip.json>]
  ${PACKAGE_NAME} workspace init [--name <name>] [--service <service>] [--force]
  ${PACKAGE_NAME} workspace add-repo <path> [--name <name>] [--service <service>] [--remote <url>]
  ${PACKAGE_NAME} workspace discover-packages [--name <name>] [--json]
  ${PACKAGE_NAME} workspace list [--name <name>] [--json]
  ${PACKAGE_NAME} workspace resolve-contracts [--name <name>] [--json]
  ${PACKAGE_NAME} workspace contract-diff --contract <path> [--name <name>]
                                      [--provider <service>] [--provider-path <path>] [--json]
  ${PACKAGE_NAME} workspace verify [--name <name>] [--json]
  ${PACKAGE_NAME} workspace consumers --provider <service> [--contract <path>] [--method <method>] [--path <route>] [--name <name>] [--json]
  ${PACKAGE_NAME} workspace providers --consumer <service> [--file <path>] [--name <name>] [--json]
  ${PACKAGE_NAME} analyze --changed src/file.ts [--depth 2] [--fail-on <level>] [--json]
  ${PACKAGE_NAME} analyze --changed-from <file> [--fail-on <level>]   NUL-separated names (git diff -z)
  ${PACKAGE_NAME} analyze --changed src/file.ts [--sarif-output parallax.sarif] [--sarif-category <id>]
  ${PACKAGE_NAME} analyze --base main [--head HEAD] [--depth 2] [--fail-on <level>] [--json]
  ${PACKAGE_NAME} graph export --report <id> [--format mermaid|json|dot]
                              [--limit 100] [--cursor nodeOffset:edgeOffset]
  ${PACKAGE_NAME} mcp serve

Agent memory:
  ${PACKAGE_NAME} remember --entity <id> --attribute <name> --value <json|string>
                        [--branch <name>] [--agent <id>] [--op assert|retract]
                        [--evidence-fact-ids id1,id2] [--supersedes-fact-ids id1,id2]
  ${PACKAGE_NAME} retract  --entity <id> --attribute <name> --value <json|string>
                        [--branch <name>] [--agent <id>]
  ${PACKAGE_NAME} forget   --fact-id <id> [--dry-run]    delete a fact and its text for good
  ${PACKAGE_NAME} recall   [--query <text>] [--semantic] [--entity <id>]
                        [--attribute <name>] [--branch <name>] [--k 20]
                        [--as-of-tx <tx-id>] [--current-only]
  ${PACKAGE_NAME} branch   --name <name> [--from <name>]
  ${PACKAGE_NAME} branch   --abandon <name>
  ${PACKAGE_NAME} branch   --restore <name>
  ${PACKAGE_NAME} merge    --target <branch> --source <branch> [--agent <id>]
  ${PACKAGE_NAME} reembed  [--model <hf-model>] [--all]
  ${PACKAGE_NAME} reflect  [--branch <name>] [--older-than-days 30] [--entity <id>] [--max-calls 20]
                        [--model <provider:id>] [--agent <id>] [--dry-run]
  ${PACKAGE_NAME} reflect  --repair [--branch <name>] [--dry-run]
  ${PACKAGE_NAME} gc-branches [--dry-run] [--max-age <days>]
  ${PACKAGE_NAME} reindex-vec [--model <hf-model>]
  ${PACKAGE_NAME} profile  --entity <id> [--branch <name>] [--k 50] [--as-of-tx <tx-id>]
  ${PACKAGE_NAME} trace    --fact-id <id> [--depth 5]
  ${PACKAGE_NAME} ingest-traces --file <traces.json>
  ${PACKAGE_NAME} query    "MATCH (a)-[r:DEPENDS_ON]->(b) RETURN a.path, b.path LIMIT 20"
  ${PACKAGE_NAME} install-agent [--config .mcp.json] [--name parallax] [--dry-run]
  ${PACKAGE_NAME} install-agent --copilot-package --target <repo> [--config .mcp.json]
                          [--name parallax] [--dry-run] [--force]
  ${PACKAGE_NAME} install-hook [--hook pre-commit|pre-push|all] [--fail-on proven]
                          [--command parallax] [--dry-run] [--force]
`);
}

function waitForShutdown(close: () => Promise<void>): Promise<void> {
  return new Promise((resolve, reject) => {
    let closing = false;
    const shutdown = (): void => {
      if (closing) return;
      closing = true;
      close().then(resolve, reject);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

function parseAgentMemoryValue(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function parseSessionImportFormat(raw: string): 'codex' | 'claude' {
  if (raw === 'codex' || raw === 'claude') return raw;
  throw new Error('import-session --format must be codex or claude');
}

main().catch((error: unknown) => {
  // A message can have several lines, and names from the repository in each of them.
  for (const line of (error instanceof Error ? error.message : String(error)).split('\n')) printErrorLine(line);
  process.exitCode = 2;
});

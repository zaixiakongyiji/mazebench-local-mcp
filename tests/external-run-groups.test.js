const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ExternalPlayService } = require("../server/external-play");
const { rankCompetitionEntries } = require("../server/run-rankings");

async function createController(service, name) {
  const session = await service.handleControllerSession(service.mcpBootstrapNonce, { name });
  return service.validateControllerToken(`Bearer ${session.controller_token}`);
}

async function waitForTerminal(run) {
  const deadline = Date.now() + 3000;
  while (!new Set(["won", "action_limit", "timed_out", "cancelled", "failed"]).has(run.status)) {
    if (Date.now() > deadline) throw new Error(`Run ${run.runId} did not finalize`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function runTests() {
  console.log("Starting External Play run group tests...");
  const ranked = rankCompetitionEntries([
    { entry_id: "entry-8", run_id: "run-8", outcome: "action_limit", rooms_visited: 4, gems_collected: 2, novelty: 20, actions_total: 5 },
    { entry_id: "entry-7", run_id: "run-7", outcome: "action_limit", rooms_visited: 4, gems_collected: 2, novelty: 20, actions_total: 3 },
    { entry_id: "entry-6", run_id: "run-6", outcome: "cancelled", rooms_visited: 99, gems_collected: 99, novelty: 99, actions_total: 1 },
    { entry_id: "entry-5", run_id: "run-5", outcome: "action_limit", rooms_visited: 3, gems_collected: 1, novelty: 10, actions_total: 7 },
    { entry_id: "entry-4", run_id: "run-4", outcome: "won", rooms_visited: 1, gems_collected: 1, novelty: 1, actions_total: 99 },
    { entry_id: "entry-3", run_id: "run-3", outcome: "action_limit", rooms_visited: 4, gems_collected: 1, novelty: 10, actions_total: 7 },
    { entry_id: "entry-2", run_id: "run-2", outcome: "action_limit", rooms_visited: 4, gems_collected: 2, novelty: 10, actions_total: 9 },
    { entry_id: "entry-1", run_id: "run-1", outcome: "action_limit", rooms_visited: 4, gems_collected: 2, novelty: 20, actions_total: 5 }
  ]);
  assert.deepEqual(ranked.map((entry) => entry.entry_id), [
    "entry-4", "entry-7", "entry-1", "entry-8", "entry-2", "entry-3", "entry-5", "entry-6"
  ]);

  const dataHome = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-group-test-"));
  const service = new ExternalPlayService({ dataHome, port: 3017, defaultMaxActions: 1 });
  await service.initialize();

  try {
    await assert.rejects(
      service.createGroup({ mode: "competition", count: 1, maxActions: 1 }),
      (error) => error?.status === 400 && error?.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      service.createGroup({ mode: "concurrent", count: 9, maxActions: 1 }),
      (error) => error?.status === 400 && error?.code === "INVALID_ARGUMENT"
    );

    console.log("  [Test 1] model identity and harness registration");
    const standalone = await service.createRun({ maxActions: 1 });
    const standaloneController = await createController(service, "codex-test-harness");
    await assert.rejects(
      service.claimRun(standaloneController, {}, "missing-model"),
      (error) => error?.status === 400 && error?.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      service.claimRun(standaloneController, { model_name: "bad\nname" }, "bad-model"),
      (error) => error?.status === 400 && error?.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      service.claimRun(standaloneController, { model_name: "x".repeat(129) }, "long-model"),
      (error) => error?.status === 400 && error?.code === "INVALID_ARGUMENT"
    );
    await assert.rejects(
      service.claimRun(standaloneController, {
        run_id: "ext-00000000-0000-4000-8000-000000000000",
        model_name: "missing-run"
      }, "missing-run"),
      (error) => error?.status === 400 && error?.code === "INVALID_ARGUMENT"
    );

    const standaloneStart = await service.claimRun(
      standaloneController,
      { model_name: "  gpt-5.6  " },
      "standalone-start"
    );
    assert.equal(standaloneStart.model_name, "gpt-5.6");
    assert.equal(standaloneStart.harness, "codex-test-harness");
    assert.equal(standaloneStart.instructions_version, "external-mcp-v2");
    assert.match(standaloneStart.run_instructions, /at most 1 game actions/);
    assert.ok(standaloneStart.observation?.current_room);

    // Idempotent retry with same operation_id returns cached start response
    const repeatAttach = await service.claimRun(standaloneController, { model_name: "gpt-5.6" }, "standalone-start");
    assert.equal(repeatAttach.run_id, standalone.runId);
    assert.equal(repeatAttach.model_name, "gpt-5.6");

    // Already bound controller calling start again returns 409 ALREADY_BOUND
    await assert.rejects(
      service.claimRun(standaloneController, { model_name: "gpt-5.6" }, "another-start-op"),
      (error) => error?.status === 409 && error?.code === "ALREADY_BOUND"
    );

    // Cross-session recovery via resume request and approval
    const recoveryController = await createController(service, "recovery-harness");
    const resumeReq = await service.createResumeRequest(recoveryController, standalone.runId);
    assert.equal(resumeReq.status, "pending_approval");
    assert.ok(resumeReq.request_id);

    // Approve with force: true
    const approveRes = await service.approveResumeRequest(resumeReq.request_id, { force: true });
    assert.equal(approveRes.status, "approved");

    const statusRes = await service.getResumeRequestStatus(recoveryController, resumeReq.request_id);
    assert.equal(statusRes.status, "approved");
    assert.equal(statusRes.lease_epoch, 2);
    assert.equal(statusRes.harness, "codex-test-harness", "The registered harness must remain immutable");

    await standalone.executeAction(
      recoveryController,
      statusRes.lease_id,
      statusRes.lease_epoch,
      "rotate_camera_left",
      {},
      "standalone-action"
    );
    await waitForTerminal(standalone);

    console.log("  [Test 2] atomic claims and frozen competition configuration");
    const competition = await service.createGroup({ mode: "competition", count: 8, maxActions: 1 });
    assert.equal(competition.status, "awaiting_claim");
    assert.equal(competition.entries.length, 8);
    assert.equal(service.activeGroupId, competition.group_id);
    await assert.rejects(
      service.createGroup({ mode: "concurrent", count: 2, maxActions: 1 }),
      (error) => error?.status === 409 && error?.code === "CONFLICT"
    );

    const groupRuns = competition.entries.map((entry) => service.getRun(entry.run_id));
    assert.equal(new Set(groupRuns.map((run) => run.worldBundleDigest)).size, 1);
    assert.equal(new Set(groupRuns.map((run) => run.baseViewerStateDigest)).size, 1);
    assert.ok(groupRuns.every((run) => run.maxActions === 1));

    const controllers = [];
    for (let index = 0; index < 8; index += 1) {
      controllers.push(await createController(service, `harness-${index + 1}`));
    }
    const starts = await Promise.all(controllers.map((controller, index) => service.claimRun(
      controller,
      { model_name: index < 2 ? "duplicate-model" : `model-${index + 1}` },
      `group-start-${index + 1}`
    )));
    assert.equal(new Set(starts.map((start) => start.run_id)).size, 8);
    assert.ok(starts.every((start) => start.group_id === competition.group_id));
    assert.equal(service.activeGroupId, null);
    assert.equal(service.claimableRunIds.length, 0);

    const overflowController = await createController(service, "overflow-harness");
    await assert.rejects(
      service.claimRun(overflowController, { model_name: "overflow-model" }, "overflow-start"),
      (error) => error?.status === 409 && error?.code === "NO_AVAILABLE_RUN"
    );

    console.log("  [Test 3] next group may wait while the prior group is running");
    const concurrent = await service.createGroup({ mode: "concurrent", count: 2, maxActions: 4 });
    assert.equal(service.activeGroupId, concurrent.group_id);
    assert.ok(groupRuns.every((run) => run.status === "active"));

    // Verify active entries report live rooms_visited and gems_collected without summary
    const activeRunningGroup = service.getGroup(competition.group_id);
    assert.equal(activeRunningGroup.status, "running");
    assert.ok(activeRunningGroup.entries.every((entry) => entry.rooms_visited >= 1), "Active run must show rooms_visited >= 1");
    assert.ok(activeRunningGroup.entries.every((entry) => entry.gems_collected >= 0));

    await Promise.all(starts.map((start, index) => groupRuns[index].executeAction(
      controllers[index],
      start.lease_id,
      start.lease_epoch,
      "rotate_camera_left",
      {},
      `group-action-${index + 1}`
    )));
    await Promise.all(groupRuns.map(waitForTerminal));

    const completedCompetition = service.getGroup(competition.group_id);
    assert.equal(completedCompetition.status, "completed");
    assert.equal(completedCompetition.result.ranking.length, 8);
    assert.deepEqual(
      completedCompetition.result.ranking.map((entry) => entry.entry_id),
      competition.entries.map((entry) => entry.entry_id)
    );
    assert.ok(completedCompetition.entries.every((entry) => entry.replay_url.includes(entry.run_id)));
    assert.equal(completedCompetition.entries.filter((entry) => entry.model_name === "duplicate-model").length, 2);

    const persistedRanking = JSON.stringify(completedCompetition.result.ranking);
    const cancelledConcurrent = await service.cancelGroup(concurrent.group_id);
    await Promise.all(concurrent.entries.map((entry) => waitForTerminal(service.getRun(entry.run_id))));
    const concurrentResult = service.getGroup(concurrent.group_id);
    assert.equal(cancelledConcurrent.group_id, concurrent.group_id);
    assert.equal(concurrentResult.status, "completed");
    assert.equal(concurrentResult.result.ranking, null);

    console.log("  [Test 4] group result and run identity survive restart");
    service.shutdown();
    const removedRunId = starts[1].run_id;
    fs.rmSync(path.join(dataHome, "external-runs", removedRunId), { recursive: true, force: true });
    const concurrentResultPath = path.join(dataHome, "external-groups", concurrent.group_id, "result.json");
    fs.writeFileSync(concurrentResultPath, `${JSON.stringify({
      ...concurrentResult.result,
      group_id: competition.group_id
    }, null, 2)}\n`, "utf8");
    const restarted = new ExternalPlayService({ dataHome, port: 3018, defaultMaxActions: 1 });
    await restarted.initialize();
    try {
      const recoveredCompetition = restarted.getGroup(competition.group_id);
      assert.equal(recoveredCompetition.status, "completed");
      assert.equal(JSON.stringify(recoveredCompetition.result.ranking), persistedRanking);
      assert.equal(restarted.getRun(removedRunId), null);
      assert.equal(
        recoveredCompetition.entries.find((entry) => entry.run_id === removedRunId)?.status,
        "action_limit",
        "the immutable group result remains authoritative after a child run is deleted"
      );
      assert.equal(restarted.getRun(starts[0].run_id).modelName, "duplicate-model");
      assert.equal(restarted.getRun(starts[0].run_id).harnessName, "harness-1");
      const recoveredConcurrent = restarted.getGroup(concurrent.group_id);
      assert.equal(recoveredConcurrent.status, "completed");
      assert.equal(recoveredConcurrent.result.group_id, concurrent.group_id);
      assert.equal(recoveredConcurrent.result.ranking, null);
      assert.ok(fs.existsSync(path.join(
        restarted.runsDir,
        starts[0].run_id,
        "summary.json"
      )));
    } finally {
      restarted.shutdown();
    }

    console.log("  [Test 5] isolated child run after recovery allows group and cancelGroup to finalize");
    const test5Service = new ExternalPlayService({ dataHome, port: 3019, defaultMaxActions: 1 });
    await test5Service.initialize();
    try {
      const test5Group = await test5Service.createGroup({ mode: "competition", count: 2, maxActions: 1 });
      const c1 = await createController(test5Service, "test5-h1");
      const c2 = await createController(test5Service, "test5-h2");
      const s1 = await test5Service.claimOrAttachRun(c1, { model_name: "test5-m1" }, "t5-s1");
      const s2 = await test5Service.claimOrAttachRun(c2, { model_name: "test5-m2" }, "t5-s2");

      // Corrupt s1 run journal so restart recovery isolates it
      test5Service.shutdown();
      const s1Journal = path.join(dataHome, "external-runs", s1.run_id, "journal.jsonl");
      fs.appendFileSync(s1Journal, "INVALID_JSON_LINE\n", "utf8");

      const test5Recovered = new ExternalPlayService({ dataHome, port: 3020, defaultMaxActions: 1 });
      await test5Recovered.initialize();
      try {
        const groupAfterRestart = test5Recovered.getGroup(test5Group.group_id);
        const s1Entry = groupAfterRestart.entries.find((e) => e.run_id === s1.run_id);
        assert.equal(s1Entry.status, "failed");
        assert.equal(s1Entry.outcome, "failed");

        // Cancel group should finalize even with the isolated missing run
        await test5Recovered.cancelGroup(test5Group.group_id);
        const s2Run = test5Recovered.getRun(s2.run_id);
        if (s2Run) await waitForTerminal(s2Run);
        const groupFinal = test5Recovered.getGroup(test5Group.group_id);
        assert.equal(groupFinal.status, "completed");
        assert.ok(groupFinal.result, "Run group must have finalized result ranking snapshot");
        assert.equal(groupFinal.result.ranking.length, 2);
      } finally {
        test5Recovered.shutdown();
      }
    } finally {
      if (test5Service.serviceState !== "SHUTDOWN") test5Service.shutdown();
    }

    console.log("  [Test 6] Group settlement failure preserves finalizing state and auto-recovers ranking");
    const test6DataHome = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-test6-"));
    const test6Service = new ExternalPlayService({ dataHome: test6DataHome, port: 3022, defaultMaxActions: 1 });
    await test6Service.initialize();
    try {
      const test6Group = await test6Service.createGroup({ mode: "competition", count: 2, maxActions: 1 });
      const c1 = await createController(test6Service, "test6-h1");
      const c2 = await createController(test6Service, "test6-h2");
      const s1 = await test6Service.claimOrAttachRun(c1, { model_name: "test6-m1" }, "t6-s1");
      const s2 = await test6Service.claimOrAttachRun(c2, { model_name: "test6-m2" }, "t6-s2");

      let failResultRename = true;
      const originalRenameSync = fs.renameSync;
      fs.renameSync = function(oldPath, newPath) {
        if (failResultRename && typeof newPath === "string" && newPath.endsWith("result.json")) {
          throw new Error("Synthetic result.json rename failure");
        }
        return originalRenameSync.apply(this, arguments);
      };

      try {
        const r1 = test6Service.getRun(s1.run_id);
        const r2 = test6Service.getRun(s2.run_id);
        await r1.executeAction(c1, s1.lease_id, s1.lease_epoch, "rotate_camera_left", {}, "t6-act1");
        await r2.executeAction(c2, s2.lease_id, s2.lease_epoch, "rotate_camera_left", {}, "t6-act2");
        await waitForTerminal(r1);
        await waitForTerminal(r2);

        // Both child runs should have completed cleanly with summaries
        assert.equal(r1.status, "action_limit");
        assert.equal(r2.status, "action_limit");
        assert.ok(fs.existsSync(r1.summaryPath));
        assert.ok(fs.existsSync(r2.summaryPath));

        // Group status must be 'finalizing', result must be null, and result.json must not exist yet
        const groupWhileFailing = test6Service.getGroup(test6Group.group_id);
        assert.equal(groupWhileFailing.status, "finalizing");
        assert.equal(groupWhileFailing.result, null);
        const resultJsonPath = path.join(test6DataHome, "external-groups", test6Group.group_id, "result.json");
        assert.ok(!fs.existsSync(resultJsonPath));

        // Now lift the synthetic storage error
        failResultRename = false;

        // Querying getGroup (simulating next frontend poll) should trigger read-through recovery
        const recoveredGroup = test6Service.getGroup(test6Group.group_id);
        assert.equal(recoveredGroup.status, "completed");
        assert.ok(recoveredGroup.result);
        assert.equal(recoveredGroup.result.ranking.length, 2);
        assert.ok(fs.existsSync(resultJsonPath));
      } finally {
        fs.renameSync = originalRenameSync;
      }
    } finally {
      test6Service.shutdown();
      fs.rmSync(test6DataHome, { recursive: true, force: true });
    }

    console.log("  [Test 7] deleteGroup removes memory state and disk directories");
    await assert.rejects(
      service.deleteGroup("non-existent-group"),
      (error) => error?.status === 404 && error?.code === "NOT_FOUND"
    );

    const test7Group = await service.createGroup({ mode: "concurrent", count: 2, maxActions: 10 });
    const test7GroupId = test7Group.group_id;
    const test7GroupDir = path.join(dataHome, "external-groups", test7GroupId);
    const test7RunIds = test7Group.entries.map((e) => e.run_id);
    const test7RunDirs = test7RunIds.map((id) => path.join(dataHome, "external-runs", id));

    assert.ok(fs.existsSync(test7GroupDir), "Group directory must exist before delete");
    for (const rDir of test7RunDirs) {
      assert.ok(fs.existsSync(rDir), "Run directory must exist before delete");
    }

    const deleteRes = await service.deleteGroup(test7GroupId);
    assert.deepEqual(deleteRes, { deleted: true, group_id: test7GroupId });
    assert.equal(service.getGroup(test7GroupId), null, "Group must be removed from memory");
    for (const rId of test7RunIds) {
      assert.equal(service.getRun(rId), null, "Child run must be removed from memory");
    }
    assert.ok(!fs.existsSync(test7GroupDir), "Group directory must be deleted from disk");
    for (const rDir of test7RunDirs) {
      assert.ok(!fs.existsSync(rDir), "Child run directory must be deleted from disk");
    }

    console.log("  [Test 8] old controller with terminal run and fresh controller concurrently claim 2-seat group");
    const test8DataHome = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-test8-"));
    const test8Service = new ExternalPlayService({ dataHome: test8DataHome, port: 3023, defaultMaxActions: 1 });
    await test8Service.initialize();
    try {
      // 1. 旧 controller 认领单局并运行到终态
      const oldSingleRun = await test8Service.createRun({ maxActions: 1 });
      const oldController = await createController(test8Service, "test8-old-harness");
      const oldClaim = await test8Service.claimRun(oldController, { model_name: "test8-old-model" }, "t8-old-claim");
      assert.equal(oldClaim.run_id, oldSingleRun.runId);

      // 执行动作使其达到 action_limit 终态
      await oldSingleRun.executeAction(
        oldController,
        oldClaim.lease_id,
        oldClaim.lease_epoch,
        "rotate_camera_left",
        {},
        "t8-old-act"
      );
      await waitForTerminal(oldSingleRun);
      assert.equal(oldSingleRun.status, "action_limit");

      // 2. 创建 2 席位并发组
      const group8 = await test8Service.createGroup({ mode: "concurrent", count: 2, maxActions: 5 });
      assert.equal(group8.status, "awaiting_claim");
      assert.equal(group8.entries.filter((e) => e.status === "armed").length, 2);
      assert.equal(test8Service.activeGroupId, group8.group_id);

      // 3. 创建一个全新 controller
      const freshController = await createController(test8Service, "test8-fresh-harness");

      // 4. 并发认领：旧连接（已完成单局终态）与全新 adapter 并发发起 claimRun
      const [claimOld, claimFresh] = await Promise.all([
        test8Service.claimRun(oldController, { model_name: "test8-old-reclaim" }, "t8-concurrent-old"),
        test8Service.claimRun(freshController, { model_name: "test8-fresh-claim" }, "t8-concurrent-fresh")
      ]);

      // 5. 严格断言
      // 两个 controller 分别认领到两个不同的 run
      assert.notEqual(claimOld.run_id, claimFresh.run_id);
      assert.notEqual(claimOld.run_id, oldSingleRun.runId);
      assert.equal(claimOld.group_id, group8.group_id);
      assert.equal(claimFresh.group_id, group8.group_id);

      // 组状态达到 2/2 全满状态 (running)，且 activeGroupId 被置为 null（已无剩余空席）
      const updatedGroup8 = test8Service.getGroup(group8.group_id);
      assert.equal(updatedGroup8.status, "running");
      const activeEntries = updatedGroup8.entries.filter((e) => e.status === "active");
      const armedEntries = updatedGroup8.entries.filter((e) => e.status === "armed");
      assert.equal(activeEntries.length, 2, "Group must be 2/2 fully claimed");
      assert.equal(armedEntries.length, 0, "No armed seats should remain");
      assert.equal(test8Service.activeGroupId, null, "Active group ID must be cleared when all seats claimed");
      assert.equal(test8Service.claimableRunIds.length, 0, "No claimable runs remaining");

      // 6. 验证两个 controller 均能凭借各自的新租约正常执行游戏动作
      const rOld = test8Service.getRun(claimOld.run_id);
      const rFresh = test8Service.getRun(claimFresh.run_id);
      const actResOld = await rOld.executeAction(
        oldController,
        claimOld.lease_id,
        claimOld.lease_epoch,
        "rotate_camera_right",
        {},
        "t8-act-old-newrun"
      );
      assert.equal(actResOld.isError, false);
      assert.equal(rOld.lastActionSeq, 1);

      const actResFresh = await rFresh.executeAction(
        freshController,
        claimFresh.lease_id,
        claimFresh.lease_epoch,
        "rotate_camera_left",
        {},
        "t8-act-fresh-newrun"
      );
      assert.equal(actResFresh.isError, false);
      assert.equal(rFresh.lastActionSeq, 1);

      // 7. 清理并等待所有 run 终态
      await test8Service.cancelGroup(group8.group_id);
      await Promise.all(group8.entries.map((entry) => waitForTerminal(test8Service.getRun(entry.run_id))));
    } finally {
      test8Service.shutdown();
      fs.rmSync(test8DataHome, { recursive: true, force: true });
    }

    console.log("  [Test 9] deleteGroup concurrent safety with finalize worker & single-pass describe()");
    const test9DataHome = fs.mkdtempSync(path.join(os.tmpdir(), "mazebench-test9-"));
    const test9Service = new ExternalPlayService({ dataHome: test9DataHome, port: 3029, defaultMaxActions: 2 });
    await test9Service.initialize();
    try {
      const group9 = await test9Service.createGroup({ mode: "concurrent", count: 2, maxActions: 2 });

      // 1. 验证 describe() 仅单遍遍历 entryResult()
      let entryResultCalls = 0;
      const origEntryResult = test9Service.groupStore.entryResult.bind(test9Service.groupStore);
      test9Service.groupStore.entryResult = (entry) => {
        entryResultCalls += 1;
        return origEntryResult(entry);
      };
      try {
        const described = test9Service.getGroup(group9.group_id);
        assert.equal(described.entries.length, 2);
        assert.equal(entryResultCalls, 2, "describe() 必须单遍计算 entryResult，不得二次遍历");
      } finally {
        test9Service.groupStore.entryResult = origEntryResult;
      }

      // 2. 认领两席并触发后台 finalize worker，同时并发执行 deleteGroup()
      const c9A = await createController(test9Service, "test9-a");
      const c9B = await createController(test9Service, "test9-b");
      const cl9A = await test9Service.claimRun(c9A, { model_name: "m9a" }, "op-9a");
      const cl9B = await test9Service.claimRun(c9B, { model_name: "m9b" }, "op-9b");
      const run9A = test9Service.getRun(cl9A.run_id);
      const run9B = test9Service.getRun(cl9B.run_id);
      const run9Dirs = [run9A.runDir, run9B.runDir];
      const group9Dir = path.join(test9DataHome, "external-groups", group9.group_id);

      let closedSubA = false;
      let closedSubB = false;
      run9A.subscribers.add({ end() { closedSubA = true; } });
      run9B.subscribers.add({ end() { closedSubB = true; } });

      // 触发异步 finalize worker 后立刻并发删除运行组，验证无写盘竞态与目录复活
      const [cancelRes, deleteRes] = await Promise.all([
        run9A.cancelRun(),
        test9Service.deleteGroup(group9.group_id)
      ]);
      assert.ok(cancelRes);
      assert.deepEqual(deleteRes, { deleted: true, group_id: group9.group_id });
      assert.equal(run9A._deleted, true);
      assert.equal(run9B._deleted, true);
      assert.equal(closedSubA, true, "deleteGroup 必须关闭子 run SSE 订阅");
      assert.equal(closedSubB, true, "deleteGroup 必须关闭子 run SSE 订阅");

      // 等待后台 setImmediate worker 全部排空，断言无残留文件或目录复活
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(fs.existsSync(group9Dir), false, "组目录不得被后台任务重新创建");
      for (const dir of run9Dirs) {
        assert.equal(fs.existsSync(dir), false, "子 run 目录不得因后台 finalize 竞态复活");
      }

      // 3. 验证 deleteGroup 先于队列中的 cancelRun/executeAction/heartbeat/observe/detach 拿到锁时，全部返回 404 且不复活定时器或目录
      const group9Rev = await test9Service.createGroup({ mode: "concurrent", count: 2, maxActions: 5 });
      const c9Rev = await createController(test9Service, "test9-rev");
      const cl9Rev = await test9Service.claimRun(c9Rev, { model_name: "m9rev" }, "op-9rev");
      const run9Rev = test9Service.getRun(cl9Rev.run_id);
      const run9RevDir = run9Rev.runDir;

      let releaseHold;
      const holdPromise = new Promise((resolveHoldReady) => {
        run9Rev.sessionMutex.withLock(async () => {
          resolveHoldReady();
          await new Promise((r) => { releaseHold = r; });
        });
      });
      await holdPromise;
      const delRevPromise = test9Service.deleteGroup(group9Rev.group_id);
      // 等待 deleteGroup 拿到 admissionMutex 并排到 run9Rev.sessionMutex 队首
      await new Promise((r) => setTimeout(r, 10));
      const queuedOps = [
        run9Rev.executeAction(c9Rev, cl9Rev.lease_id, cl9Rev.lease_epoch, "rotate_camera_left", {}, "op-rev-act").catch((e) => e),
        run9Rev.heartbeat(c9Rev, cl9Rev.lease_id, cl9Rev.lease_epoch).catch((e) => e),
        run9Rev.cancelRun().catch((e) => e),
        run9Rev.observe(c9Rev).catch((e) => e),
        run9Rev.detach(c9Rev, cl9Rev.lease_id, cl9Rev.lease_epoch).catch((e) => e)
      ];
      releaseHold();
      const [delRevRes, actRevErr, hbRevErr, cancelRevErr, obsRevErr, detachRevErr] = await Promise.all([
        delRevPromise,
        ...queuedOps
      ]);
      assert.deepEqual(delRevRes, { deleted: true, group_id: group9Rev.group_id });
      for (const [label, err] of [
        ["executeAction", actRevErr],
        ["heartbeat", hbRevErr],
        ["cancelRun", cancelRevErr],
        ["observe", obsRevErr],
        ["detach", detachRevErr]
      ]) {
        assert.equal(err?.status, 404, `${label} 在 deleteGroup 抢先拿锁后必须返回 404 而非 500/ENOENT`);
        assert.equal(err?.code, "NOT_FOUND", `${label} 必须返回 NOT_FOUND`);
      }
      assert.equal(run9Rev.currentLease, null, "删除后必须清空 currentLease");
      assert.equal(run9Rev.leaseTimer, null, "删除后 heartbeat 不得复活 leaseTimer");
      assert.equal(fs.existsSync(run9RevDir), false, "排队操作不得重建已删目录");
    } finally {
      test9Service.shutdown();
      fs.rmSync(test9DataHome, { recursive: true, force: true });
    }
  } finally {
    if (service.serviceState !== "SHUTDOWN") service.shutdown();
    fs.rmSync(dataHome, { recursive: true, force: true });
  }

  console.log("All External Play run group tests PASSED!");
}

runTests().catch((error) => {
  console.error("External Play run group tests failed:", error);
  process.exit(1);
});

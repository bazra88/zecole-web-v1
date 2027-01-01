import assert from "node:assert/strict";
import { classifyMissing } from "./horizon-plus-guard.mjs";

const base = { category: "indie_catalog", savedCount: 55, missingCount: 1, attemptCounts: [54, 54, 54] };
assert.equal(classifyMissing({ ...base, missingCount: 0 }), "none", "빠진 게임 없음");
assert.equal(classifyMissing(base), "accepted", "세 번 모두 같은 개수로 1개 빠짐");
assert.equal(classifyMissing({ ...base, attemptCounts: [54, 50, 54] }), "blocked", "회차마다 개수가 다름");
assert.equal(classifyMissing({ ...base, attemptCounts: [54] }), "blocked", "한 번만 읽음");
assert.equal(classifyMissing({ ...base, missingCount: 9 }), "accepted", "한도(15%)까지 허용");
assert.equal(classifyMissing({ ...base, missingCount: 10 }), "blocked", "한도 초과(한국 IP로 읽은 경우 등)");
assert.equal(classifyMissing({ ...base, category: "monthly_games", savedCount: 2, attemptCounts: [2, 2, 2] }), "blocked", "월간 게임은 항상 막음");
console.log("호라이즌 플러스 변경 판단 시험 통과");

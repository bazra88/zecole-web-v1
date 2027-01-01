// 이번 달에 이미 저장된 게임이 새 수집 결과에서 빠졌을 때, 정상 변경인지 읽기 실패인지 판단한다.
// 메타는 1일 당일에도 목록을 나눠서 바꾸므로(2027-01-01 사례) 빠진 게임이 있다고 무조건 막으면 안 된다.
// 카탈로그는 모든 회차에서 개수가 같고 빠진 수가 적을 때만 정상 변경으로 본다.
// 월간 게임은 달 중간에 바뀌지 않으므로 하나라도 빠지면 읽기 실패로 본다.
export function removalLimit(savedCount) {
  return Math.max(3, Math.ceil(savedCount * 0.15));
}

export function classifyMissing({ category, savedCount, missingCount, attemptCounts }) {
  if (!missingCount) return "none";
  if (category === "monthly_games") return "blocked";
  const stable = attemptCounts.length >= 3 && attemptCounts.every((count) => count === attemptCounts[0]);
  return stable && missingCount <= removalLimit(savedCount) ? "accepted" : "blocked";
}

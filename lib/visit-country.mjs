// 방문할 때 Meta를 다시 조회하는 일(/api/games/visit, /api/media/trailer)은 한국 접속에만 허용한다.
// 해외 프록시로 IP를 바꿔 가며 게임 상세를 훑는 자동 접속이 원화 조회 한도(24시간 100회)를
// 다 써서, 한국 방문자가 최신 가격을 받지 못했다(2026-12-12 확인: 갱신된 게임 131개 중 108개가
// 해외 접속뿐). 지문이 국내 일반 크롬과 같아 방화벽 지문 규칙으로는 가를 수 없다.
// 해외 접속도 사이트는 그대로 쓰고, 저장된 가격을 본다.
//
// x-vercel-ip-country는 Vercel이 접속 IP로 채우며 방문자가 보낸 값은 덮어쓴다.
// 값이 없으면(로컬 개발, 국가를 알 수 없는 IP) 막지 않는다.
export function isOverseasRequest(headers) {
  const country = headers.get('x-vercel-ip-country');
  return Boolean(country) && country.toUpperCase() !== 'KR';
}

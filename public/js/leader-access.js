// ============================================================================
// BUSAN HAK PORT INFO — Copyright (c) 2026 이춘학 (luxrank@gmail.com). All rights reserved.
// 사유 소프트웨어입니다. 저작권자의 사전 서면 동의 없이 복제·배포·수정·2차적 저작물 작성·
// 역분석·디컴파일을 할 수 없습니다. 자세한 내용은 저장소의 LICENSE 파일을 참고하세요.
// ============================================================================

// 조장 접근 비밀번호 SHA-256 해시 (평문은 코드에 두지 않습니다 — 2026-11-17)
const LEADER_ACCESS_PW_HASH = "d1943935713b9c4a85942510d3385cfadac4202ba70ab7d9df889b139de86e69";
// 2026-11-29 운영자 요청: 조장 비밀번호는 그대로 두고 관리자 공통(마스터) 비밀번호도 함께 인정합니다.
const LEADER_MASTER_PW_HASH = "6cda3286b168d396ec539b002b14f58a6aebd453b6e5bc146c2d82dfd2614bc3";

/**
 * 조장 근무일 접근 권한 검증 모듈
 * @param {Event} event - 클릭 이벤트 객체
 */
async function verifyLeaderAccess(event) {
    try {
        // 1. 기본 이벤트 전파 차단
        if (event) {
            event.preventDefault();
            event.stopPropagation();
        }

        // 2. 요청하신 안내 문구와 함께 비밀번호 입력창 호출
        const userPassword = prompt("비밀번호를 입력하세요.\n(비밀번호는 제작자에게 문의 바랍니다. 문의: luxrank@gmail.com / 문자: 010-2846-8906)");

        // 3. 취소 버튼을 누르거나 빈값일 경우 안전하게 중단 (예외 처리)
        if (userPassword === null) {
            return false;
        }

        // 4. 비밀번호 확인 (SHA-256 해시 비교)
        const enteredHash = String(await sha256Hex(userPassword.trim()) || "").toLowerCase();
        if (enteredHash && (enteredHash === LEADER_ACCESS_PW_HASH || enteredHash === LEADER_MASTER_PW_HASH)) {
            alert("인증되었습니다.");
            
            // 5. 원래 실행되어야 할 함수가 있다면 안전하게 호출, 없으면 관리자 페이지 등으로 연결
            if (typeof openLeaderSchedule === "function") {
                openLeaderSchedule();
            } else {
                // 만약 연결된 함수가 없다면 기본 동작이나 페이지 이동 처리 가능
                console.warn("openLeaderSchedule 함수가 정의되어 있지 않습니다.");
            }
        } else {
            alert("비밀번호가 일치하지 않습니다.");
            return false;
        }
    } catch (error) {
        // 6. 런타임 에러 핸들링 (OWASP 방어 지침 준수)
        console.error("비밀번호 검증 중 오류 발생:", error);
        alert("일시적인 오류가 발생했습니다. 다시 시도해 주세요.");
        return false;
    }
}

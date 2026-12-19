# Stickman 원본 구현 기준선

## 읽는 법

대상은 [Stickman 원본 커밋](https://github.com/neuwcodebox/Stickman/commit/5015ae0924baf7a7ccf5d261087ea6da27ed68e6)이다. 아래 내용은 소스 기준이다. 기존 Discord 앱·길드·역할·저장 파일의 존속, 동작 여부, 사이트 공개 상태는 검증하지 않았다. 구체적 운영 ID와 사용자 데이터는 옮기지 않았다. **원본의 구현은 신규 요구사항이 아니다.** 포팅 범위와 수용 기준은 [SPEC](SPEC.md)에서 관리한다.

## 런타임과 이벤트

[프로젝트 파일](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/Stickman.csproj)은 .NET Core 2.1 콘솔 앱이며 DSharpPlus·CommandsNext·Interactivity 4.2.0, Jint 2.11.58을 참조한다. [Program](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/Program.cs)은 인자 또는 로컬 `bot.txt`에서 접속 값을 받고, 6개 명령 모듈과 상태·프로필·제재·서브채널·키워드 서비스를 연결한다. [DiscordBot](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/DiscordBot.cs)은 접두사 `?`와 대소문자 무시를 설정한다. 준비 이벤트 후 서비스를 초기화하고 약 1초 주기로 갱신한다. [GlobalMessenger](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/GlobalMessenger.cs)가 메시지/리액션 및 모듈 간 명령을 전달하며, 원본의 리액션 추가·제거 전달은 그 자체로 독립 사용자 기능이 아니다. 정상 종료에서는 서비스 정리 콜백이 호출된다. 프로그램에 박힌 서버·역할·채널 설정은 [DiscordConstants](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/DiscordConstants.cs) 등을 참고하되 재사용 여부를 운영에서 확인한다.

## 모든 명시적 명령

| 모듈 | 공개 명령·별칭 | 원본 동작과 권한 |
| --- | --- | --- |
| [기본](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/Command/BasicCommand.cs) | `ping`, `pick` | 응답 테스트, 줄바꿈 → 쉼표 → 공백 우선순위로 후보 분리 후 무작위 선택. 빈 입력은 응답하지 않음 |
| 기본 | `shutdown`, `status`, `delstatus` | 숨겨진 소유자 전용 명령. 종료 요청, 상태 문구 추가·제거 |
| 기본 | `js` | 별도 소유자 검사 없이 입력 JavaScript를 평가. 역사적 동작만 기록하며 신규 구현에서 제외 |
| [메모](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/Command/MemoCommand.cs) | `memo`, `delmemo`, `append`, `appendln` | 조회 또는 본문 저장, 삭제, 본문 이어쓰기/줄 추가. 조회는 메모 리디렉션을 따라가며 순환 시 출력 없이 중단. 메모 저장소는 프로세스 공용이며 명령에 별도 편집·삭제 역할 검사가 없음 |
| 메모 | `rawmemo`, `memos`, `recent` | 원문 텍스트 파일 첨부, 제목 부분 일치 검색(최대 20개), 최근 수정 표시(프로세스 내 수정 20건, 재시작하면 목록 초기화) |
| 메모 | `revision` (`rev`), `revert` | 특정 리비전 원문과 이전/지정 리비전 복구 |
| [회원](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/Command/MembershipCommand.cs) | `profile`, `introduce` | 본인 또는 멘션 대상의 프로필·레벨·XP 표시, 본인 소개 수정 |
| 회원 | `welcome`, `punish`, `release` | 스태프 회원 역할 부여(한 번에 여러 멤버), 한 명 대상 시간제·무기한 정지와 해제 |
| [서브채널](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/Command/SubChannelCommand.cs) | `channel`, `channels`, `join`, `leave`, `close` | 신청·목록·참여·탈퇴·영구 삭제. 생성·참여는 회원, 삭제는 스태프 확인 필요. 생성 시 이름·주제를 받고 신청자 확인 및 비스태프 신청에 스태프 승인 |
| [알림](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/Command/KeywordCommand.cs) | `keyword` | 인자 없이 목록, 키워드 입력 시 등록/제거 토글 |
| [작품](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/Command/PowderCommand.cs) | `id` | Powder Toy 저장 ID로 HTML 조회 후 제목·작성자·이미지·표 수·설명과 작품/다운로드/플레이 링크 제공 |

총 27개 명시 명령과 `rev` 별칭. 프레임워크 내장 명령 동작은 직접 정의한 목록과 구분한다.

## 백그라운드 사용자 흐름

- **가입·인증·작품:** [Program](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/Program.cs)은 신규 입장자에게 카페 댓글 인증 안내를 DM으로 보낸다. 스태프가 확인하고 승인하며, 네이버 댓글 조회나 계정 연결은 없다. 작품 채널에서 특정 카페 링크가 포함되면 하트 리액션을 추가한다.
- **프로필:** [ProfileService](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/MemberService/ProfileService.cs)는 길드 메시지에 XP 기본 1, 일반 4, 질문 10, 작품 채널 내 지정 카페 링크 500을 부여하고 회원 인증 채널은 제외한다. 원본 이벤트에는 봇 작성자 필터가 없다. [UserManager](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/MemberService/UserManager.cs)는 XP 1,000마다 레벨을 올리고 잔여점을 남긴다. 변경은 메모리 캐시 후 약 5분 주기와 정상 종료 시 기록한다.
- **제재:** [JudgeService](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/MemberService/JudgeService.cs)는 길드 채팅에서 연속 발언 타이밍과 사용자별 누적 점수를 검사해 자동 제재를 요청하고 예외 채널·역할을 둔다. 스태프 수동 제재와 함께 큐에서 처리하며 회원/정지 역할을 교체하고 만료 시 해제한다. 일요일에 가중 상태를 초기화한다. 자동 제재용 점수 이력 전체는 저장하지 않고, 현재 정지 중인 사용자에 한해 가중 횟수를 만료값과 함께 저장한다. 수동 정지의 명령 응답은 실제 역할 변경 완료를 입증하지 않는다. 신규 자동 제재 정책을 원본과 동일하다고 가정하지 않는다.
- **키워드:** [KeywordService](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/KeywordService/KeywordService.cs)와 [KeywordSet](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/KeywordService/KeywordSet.cs)은 최대 10개 등록과 본문 부분 문자열 검색을 구현한다. 봇·사용자 멘션이 있는 메시지·본인 메시지는 대상에서 제외하고, 원본 채널을 볼 수 있는 수신자에게만 채널·작성자·메시지 내용 DM을 큐잉한다. 전송 실패나 권한 변경 시 기존 구현이 보장하지 않는 동작은 새 테스트에서 별도로 정의한다.
- **서브채널:** [SubchannelService](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/SubchannelService/SubchannelService.cs)는 길드 내 지정 카테고리의 실제 텍스트 채널과 대응 역할을 관리한다. 기본 역할은 접근 불가, 참가 역할만 접근 허용이다. 목록은 채널명과 주제를 보여주고, 채널 본문 열람은 별도 참가 역할로 제어한다. 이름은 공백을 하이픈으로 바꾸고 소문자로 정규화하며 생성 시 최대 10자와 문자·숫자·하이픈을 검사한다. 생성 중 실패 시 역할과 이미 만든 채널 정리를 시도하며, 폐쇄는 채널과 역할을 삭제한다. 내부 `ReopenChannel` 분기는 미구현이며 등록 명령이 아니다.
- **상태:** [BotStatus](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/BotService/BotStatus.cs)는 `status.txt` 목록에서 무작위로 상태를 고르거나 지우며, 약 1–61분 간격으로 갱신한다.
- **작품 플레이:** [기존 Pages HTML](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/docs/ptsave.html)은 외부 링크에서 받은 ID로 TPT 앱 전용 URI를 열려고 한다. 기본 조회·미리보기·파일 내려받기와 다른 기능이며 현재 브라우저에서 실행되는지는 미확인이다. 원본 조회는 양의 UInt32 ID만 받고 HTTP 오류와 없는 작품을 같은 문구로 처리한다.

## 저장 형식과 이관 후보

| 상태 | 원본 위치·형식 | 확인할 사항 |
| --- | --- | --- |
| 메모·수정 이력 | [MemoManager](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/MemoService/MemoManager.cs): `Memo/*.txt` 현재, `*.rev` 스냅샷, `*.bak` 백업. 제목·리비전 헤더와 원문, 파일 수정 시각 | 첫 저장은 리비전 0, 수정 시 이전본을 보존한다. 삭제 시 마지막 본문을 .bak 및 .rev로 보존하고 현재본만 지운다. 일반 되돌리기는 삭제 상태에서는 .bak, 현재본이 있으면 직전 리비전을 읽는다. 이관은 삭제 상태를 현재 메모로 되살리지 않는다. 제목 정규화 충돌과 손상 파일을 보고한다 |
| 메모 표시 | [Memo](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/MemoService/Memo.cs): 제목/필드, 링크/이미지/푸터 지시문과 내장 스크립트 | 보존하는 메모 원문은 데이터로만 취급. 리디렉션 및 표현 문법은 별도로 이관 범위를 결정 |
| 키워드 | [KeywordManager](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/KeywordService/KeywordManager.cs)·[KeywordSet](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/KeywordService/KeywordSet.cs): `Keyword/<id>.dat`, UInt64 ID, Int32 개수, .NET 문자열들 | 계정과 현재 길드의 권한을 별개로 검증 |
| 프로필 | [UserProfile](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/MemberService/UserProfile.cs): `User/<id>.dat`, UInt64 ID, .NET 소개 문자열, UInt64 레벨, Int32 XP | ID/레벨의 정밀도, 누락 파일, 저장 전 캐시에 있던 데이터 |
| 제재 | [JudgeService](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/MemberService/JudgeService.cs): `Judge/punish.dat`, 레코드 개수 및 ID·DateTime 바이너리 만료값·누적 제재 수 | 만료 시간대, 실제 역할과의 불일치. 자동 이관으로 제재를 재발동하지 않음 |
| 상태 문구 | [BotStatus](https://github.com/neuwcodebox/Stickman/blob/5015ae0924baf7a7ccf5d261087ea6da27ed68e6/Stickman/BotService/BotStatus.cs): `status.txt`, 한 줄당 문구 하나 | 현행 목록 존재 여부. 파일과 별개인 Discord 역할/채널은 그대로 보존 |
| 디스코드 권한 | 길드에 등록된 채널·역할 및 권한 덮어쓰기 | 새 ID 생성으로 대체하지 않고 운영 승인을 받아 기존 ID와 설정을 매핑 |
| 접속 비밀 | `bot.txt` 또는 실행 인자 | 이관/커밋 대상 아님. 새 설정이나 승인된 배포 비밀로 주입 |

## 그대로 복제하지 않을 부분

원본 명령 로그는 전문을 포함할 수 있고 예외 응답은 내부 메시지를 드러낸다. 일부 대화형 확인은 발화자만 보고 채널 또는 해당 신청과의 연결을 확인하지 않는다. 원래 채널 생성과 열람 권한 설정도 별도 호출이라 초기 접근 정책은 상위 카테고리 설정의 영향을 받는다. 메시지 전송 경로와 길드 권한은 새 봇에서 분리 검증한다. 원본의 숫자 ID, 명령 대기 시간, 역할명, 자동 제재 조건은 구조 확인을 위한 기준선이지 새 서비스에 대한 확정 사양이 아니다.

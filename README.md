# Stickman Next

TPT & Logisim 커뮤니티의 Discord 봇 [Stickman](https://github.com/neuwcodebox/Stickman)을 TypeScript로 포팅한 프로젝트다. Powder Toy 작품을 조회하고, 커뮤니티 메모·키워드 알림·회원·선택형 서브채널을 관리한다.

## 시작하기

Node.js 26 LTS를 권장한다. 테스트용 Discord 앱을 길드에 설치하고 Developer Portal에서 **Server Members Intent**와 **Message Content Intent**를 켠다. 기본 응답에는 메시지·임베드·첨부 전송, 작품 자동 반응에는 리액션, 운영 기능에는 역할·채널 관리 권한을 준다. 역할 변경을 사용하는 경우 봇 역할은 관리 대상 역할보다 위에 둔다. 전체 관리자 권한은 필요 없다.

```sh
npm ci
npm run check
cp .env.example .env
# .env에 테스트 길드 ID, 봇 토큰과 기능별 역할·채널 ID 입력
npm start -- register --guild <테스트_길드_ID>
npm start
```

명령 등록은 지정 길드에만 적용되고 기동 시 반복하지 않는다. 기존 봇이 운영 중이면 같은 토큰으로 두 프로세스를 동시에 실행하지 않는다. 데이터는 `STICKMAN_DB`에 저장된다. 백업이 있으면 [이관 미리보기](docs/MIGRATION.md)를 먼저 사용한다. 서버에서 제공하는 환경 변수가 로컬 `.env`보다 우선한다.

## 명령

| 용도 | 명령 |
| --- | --- |
| 작품 조회·기본 | `/id`, `/ping`, `/pick` |
| 메모 관리 | `/memo view`, `set`, `append`, `append-line`, `raw`, `search`, `recent`, `revision`, `restore`, `delete` |
| 프로필·알림 | `/profile`, `/introduce`, `/keyword` |
| 운영 | `/welcome`, `/punish`, `/release`, `/presence` |
| 서브채널 | `/subchannel request`, `list`, `join`, `leave`, `close`, `adopt`, `review` |

명령은 Discord 슬래시 메뉴에서 실행한다. 기존 서브채널은 지정 카테고리의 채널과 `Sub-채널명` 역할이 일치하면 봇이 자동으로 연결한다. 공통 역할과 같은 기본 권한은 연결을 막지 않는다. 다른 권한까지 부여하는 역할은 목록에만 표시하고 자동 참가에 사용하지 않는다. 예외 채널은 `/subchannel adopt-legacy` 또는 `/subchannel adopt`로 점검한다. 승인 채널을 지정하지 않아도 스태프가 `/subchannel pending`과 `/subchannel decide`로 신청을 처리한다.

메모는 원문의 제목·필드·이미지·푸터를 카드로 표시하며 `/memo raw`에서 원문을 내려받을 수 있다. 메모 속 코드는 실행하지 않는다. 작품 카드에는 미리보기와 다운로드, Powder Toy 앱에 넘길 `ptsave:<ID>` 인자가 표시된다.

자동 제재는 기본 꺼짐이다. 원래 인증·조용 채널과 스태프·회원·정지 역할을 확인하고 `DISCORD_AUTO_MODERATION=on`과 `DISCORD_QUIET_CHANNEL_ID`를 설정하면 짧은 시간의 반복 발언을 감지해 기간제 정지한다. 스태프와 서버 관리자에게는 적용하지 않는다.

## 문서

- [원본 구현](docs/LEGACY.md): 기존 명령·이벤트·데이터
- [요구사항](docs/SPEC.md) · [기술 설계](docs/TECH.md) · [개발 계획](docs/PLAN.md)
- [기존 데이터 이관](docs/MIGRATION.md)

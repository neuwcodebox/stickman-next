# TypeScript 포팅 기준선

- **관련 요구·단계:** F1–F6, N1–N4, P1
- **결정:** 원본과 분리된 저장소에서 기존 동작을 먼저 문서화한다. TypeScript와 Discord Gateway를 사용하고 오라클 서버 배포를 목표로 한다. 이번 단계에서 구현·배포하지 않는다.
- **이유:** 플랫폼과 운영 구조는 단순하게 유지하되, 기존 사용자 흐름과 데이터/권한을 코드에 묻히지 않게 한다. C#은 신규 구현이나 이관 도구에 사용하지 않는다.
- **근거:** [원본 소스 기준선](https://github.com/neuwcodebox/Stickman/tree/5015ae0924baf7a7ccf5d261087ea6da27ed68e6), [dev-harness 기준선](https://github.com/neuwcodebox/dev-harness/tree/cb13a3ebd4445ef4175e4b27d7170649e1c90d62), [원본 구현 문서](../LEGACY.md).

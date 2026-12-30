/**
 * 산마루축제 장기자랑 채점표 — Vercel Serverless API (Upstash Redis)
 *
 * 기존 Google Apps Script(Code.gs) 백엔드와 같은 요청·응답 형식을 그대로 제공합니다.
 *   GET  /api?action=state&uid=...   (공개 상태: 순위·집계 점수·채점 현황 미포함)
 *   POST /api  (JSON 본문: { action, user_id, admin_pin, ... })
 *   POST /api  { action: "admin_state", admin_pin: "..." }  (관리자 전용 전체 상태)
 *
 * 외부 패키지 없이 Node.js 내장 fetch 로 Upstash Redis REST API 를 호출합니다.
 * 필요한 환경변수(둘 중 한 쌍, Vercel Upstash 연동이 주입):
 *   KV_REST_API_URL / KV_REST_API_TOKEN
 *   UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN
 *
 * 저장 구조(모두 Redis Hash, 항목별 필드로 분리해 동시 입력 시에도 서로 덮어쓰지 않음)
 *   sanmaru:config   : festival_title, judge_count, admin_pin, score_mode
 *   sanmaru:criteria : <criterion_id> -> JSON {id, name, max_score, sort_order}
 *   sanmaru:teams    : <team_id>      -> JSON {id, grade, team_name, genre, title, participants, perform_order}
 *   sanmaru:judges   : <slot_no>      -> JSON {slot_no, user_id, judge_name, joined_at}
 *   sanmaru:scores   : <team_id>:<judge_slot>:<criterion_id> -> JSON {team_id, judge_slot, criterion_id, score, updated_at}
 *   sanmaru:seeded   : "1" (최초 기본값 시드 완료 표시)
 */

"use strict";

const KEY_PREFIX = "sanmaru:";
const KEYS = {
  config: KEY_PREFIX + "config",
  criteria: KEY_PREFIX + "criteria",
  teams: KEY_PREFIX + "teams",
  judges: KEY_PREFIX + "judges",
  scores: KEY_PREFIX + "scores",
  seeded: KEY_PREFIX + "seeded"
};

const SEED_CONFIG = {
  festival_title: "대경중학교 산마루축제 장기자랑",
  judge_count: "5",
  admin_pin: "1234",
  score_mode: "sum"
};

const SEED_CRITERIA = [
  { id: 1, name: "완성도·실력", max_score: 30, sort_order: 1 },
  { id: 2, name: "무대매너·표현력", max_score: 30, sort_order: 2 },
  { id: 3, name: "창의성·구성", max_score: 20, sort_order: 3 },
  { id: 4, name: "관객 호응도", max_score: 20, sort_order: 4 }
];

const SEED_TEAMS = [
  { id: 1, grade: 1, team_name: "1학년 1반", genre: "댄스", title: "Magnetic + Supernova 메들리", participants: "김서연, 박지우 외 5명", perform_order: 1 },
  { id: 2, grade: 1, team_name: "1학년 3반", genre: "밴드", title: "한 페이지가 될 수 있게", participants: "이준호, 최민재 외 3명", perform_order: 2 },
  { id: 3, grade: 2, team_name: "2학년 2반", genre: "보컬", title: "밤양갱 (어쿠스틱 편곡)", participants: "정하은, 윤도현", perform_order: 1 },
  { id: 4, grade: 2, team_name: "2학년 4반", genre: "댄스", title: "고민중독 퍼포먼스", participants: "강태양 외 6명", perform_order: 2 },
  { id: 5, grade: 3, team_name: "3학년 1반", genre: "밴드", title: "사건의 지평선", participants: "송유진, 한결 외 4명", perform_order: 1 },
  { id: 6, grade: 3, team_name: "3학년 5반", genre: "꽁트·퍼포먼스", title: "대경중 3년의 기록", participants: "오지훈 외 7명", perform_order: 2 }
];

/* ================================ Redis REST ================================ */

function redisConfig_() {
  const kvUrl = String(process.env.KV_REST_API_URL || "").trim();
  const kvToken = String(process.env.KV_REST_API_TOKEN || "").trim();
  const upUrl = String(process.env.UPSTASH_REDIS_REST_URL || "").trim();
  const upToken = String(process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
  const url = kvUrl || upUrl;
  const token = kvUrl ? (kvToken || upToken) : upToken;
  if (!url || !token) {
    throw new Error("Redis 환경변수(KV_REST_API_URL/KV_REST_API_TOKEN 또는 UPSTASH_REDIS_REST_URL/UPSTASH_REDIS_REST_TOKEN)가 설정되지 않았습니다.");
  }
  return { url: url.replace(/\/+$/, ""), token };
}

async function redisCommand_(command) {
  const { url, token } = redisConfig_();
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(command),
    cache: "no-store"
  });
  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw new Error("Redis 응답을 해석할 수 없습니다.");
  }
  if (!res.ok || (data && data.error)) {
    throw new Error("Redis 오류: " + ((data && data.error) || ("HTTP " + res.status)));
  }
  return data ? data.result : null;
}

async function redisPipeline_(commands) {
  if (!commands || commands.length === 0) return [];
  const { url, token } = redisConfig_();
  const res = await fetch(url + "/pipeline", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json"
    },
    body: JSON.stringify(commands),
    cache: "no-store"
  });
  let data;
  try {
    data = await res.json();
  } catch (e) {
    throw new Error("Redis 응답을 해석할 수 없습니다.");
  }
  if (!res.ok || !Array.isArray(data)) {
    throw new Error("Redis 오류: " + ((data && data.error) || ("HTTP " + res.status)));
  }
  return data.map(function (item) {
    if (item && item.error) throw new Error("Redis 오류: " + item.error);
    return item ? item.result : null;
  });
}

/* ================================ 초기 시드 ================================ */

let seedChecked_ = false;

async function seedDefaults_() {
  const cmds = [];
  for (const k of Object.keys(SEED_CONFIG)) {
    cmds.push(["HSETNX", KEYS.config, k, String(SEED_CONFIG[k])]);
  }
  for (const c of SEED_CRITERIA) {
    cmds.push(["HSETNX", KEYS.criteria, String(c.id), JSON.stringify(c)]);
  }
  for (const t of SEED_TEAMS) {
    cmds.push(["HSETNX", KEYS.teams, String(t.id), JSON.stringify(t)]);
  }
  try {
    await redisPipeline_(cmds);
  } catch (e) {
    try { await redisCommand_(["DEL", KEYS.seeded]); } catch (e2) {}
    throw e;
  }
}

async function ensureSeeded_() {
  if (seedChecked_) return;
  let flag = await redisCommand_(["SET", KEYS.seeded, "1", "NX"]);
  if (flag === "OK") {
    await seedDefaults_();
    seedChecked_ = true;
    return;
  }
  // 다른 인스턴스가 이미 시드했거나 시드 중이다. 시드 데이터가 보일 때까지 잠깐 기다린다.
  for (let i = 0; i < 15; i++) {
    const cfgCount = await redisCommand_(["HLEN", KEYS.config]);
    if (Number(cfgCount) > 0) {
      seedChecked_ = true;
      return;
    }
    await new Promise(function (resolve) { setTimeout(resolve, 100); });
  }
  // 플래그만 남고 데이터가 없으면(시드 중 중단 등) 다시 시드한다.
  await redisCommand_(["DEL", KEYS.seeded]);
  flag = await redisCommand_(["SET", KEYS.seeded, "1", "NX"]);
  if (flag === "OK") await seedDefaults_();
  seedChecked_ = true;
}

/* ================================ 읽기 ================================ */

function parseHash_(value) {
  if (!value) return {};
  if (Array.isArray(value)) {
    const obj = {};
    for (let i = 0; i + 1 < value.length; i += 2) obj[String(value[i])] = value[i + 1];
    return obj;
  }
  if (typeof value === "object") return value;
  return {};
}

async function loadRaw_() {
  const results = await redisPipeline_([
    ["HGETALL", KEYS.config],
    ["HGETALL", KEYS.criteria],
    ["HGETALL", KEYS.teams],
    ["HGETALL", KEYS.judges],
    ["HGETALL", KEYS.scores]
  ]);
  return {
    config: parseHash_(results[0]),
    criteria: parseHash_(results[1]),
    teams: parseHash_(results[2]),
    judges: parseHash_(results[3]),
    scores: parseHash_(results[4])
  };
}

// closed_grades 값(JSON 배열 "[1,2]" 또는 쉼표 구분 "1,2")을 양의 정수 배열(정렬·중복 제거)로 파싱한다.
// 키가 없거나 비어 있으면 [] — 모든 학년 채점 가능(기존 데이터 마이그레이션 불필요).
function parseClosedGrades_(value) {
  if (value === undefined || value === null) return [];
  let items = [];
  if (Array.isArray(value)) {
    items = value;
  } else {
    const s = String(value).trim();
    if (!s) return [];
    if (s.charAt(0) === "[") {
      try {
        const parsed = JSON.parse(s);
        if (Array.isArray(parsed)) items = parsed;
      } catch (e) {
        items = [];
      }
    } else {
      items = s.split(",");
    }
  }
  const seen = {};
  for (let i = 0; i < items.length; i++) {
    const g = strictInt_(items[i]);
    if (g !== null && g > 0) seen[g] = true;
  }
  return Object.keys(seen).map(function (k) { return Number(k); }).sort(function (a, b) { return a - b; });
}

function readConfig_(hash) {
  const map = {};
  const src = hash || {};
  for (const k of Object.keys(src)) map[String(k)] = String(src[k]);

  let jc = int_(map["judge_count"], 5);
  if (jc < 1) jc = 1;
  const mode = map["score_mode"] === "sum" ? "sum" : "average";
  const pin = (map["admin_pin"] === undefined || map["admin_pin"] === "") ? "1234" : String(map["admin_pin"]);
  const closedRaw = String(map["scoring_closed"] === undefined ? "" : map["scoring_closed"]).trim().toLowerCase();

  return {
    festival_title: map["festival_title"] || "학교 축제 장기자랑",
    judge_count: jc,
    score_mode: mode,
    admin_pin: pin,
    // 키가 없으면 기본값 false(채점 진행 중) — 기존 데이터 마이그레이션 불필요.
    scoring_closed: closedRaw === "1" || closedRaw === "true",
    // 학년별 채점 마감 목록 (정렬·중복 제거된 양의 정수 배열). 키가 없으면 [] — 모든 학년 채점 가능.
    closed_grades: parseClosedGrades_(map["closed_grades"])
  };
}

// 해당 학년이 마감 상태인가 (전체 마감이면 모든 학년 마감으로 취급).
function isGradeClosed_(cfg, grade) {
  if (!cfg) return false;
  if (cfg.scoring_closed) return true;
  const g = strictInt_(grade);
  if (g === null || g <= 0) return false;
  const list = cfg.closed_grades || [];
  return list.indexOf(g) >= 0;
}

// 학년별 마감된 학년이 하나라도 있는가 (전체 마감 포함).
function hasClosedGrades_(cfg) {
  if (!cfg) return false;
  if (cfg.scoring_closed) return true;
  return (cfg.closed_grades || []).length > 0;
}

function readCriteria_(hash) {
  const list = [];
  const src = hash || {};
  for (const k of Object.keys(src)) {
    let row;
    try { row = JSON.parse(src[k]); } catch (e) { continue; }
    if (!row || typeof row !== "object") continue;
    const id = int_(row.id, 0);
    if (id <= 0) continue;
    list.push({
      id: id,
      name: String(row.name || ""),
      max_score: int_(row.max_score, 0),
      sort_order: int_(row.sort_order, 0)
    });
  }
  list.sort(function (a, b) {
    return (a.sort_order - b.sort_order) || (a.id - b.id);
  });
  return list;
}

function readTeams_(hash) {
  const list = [];
  const src = hash || {};
  for (const k of Object.keys(src)) {
    let row;
    try { row = JSON.parse(src[k]); } catch (e) { continue; }
    if (!row || typeof row !== "object") continue;
    const id = int_(row.id, 0);
    if (id <= 0) continue;
    list.push({
      id: id,
      grade: int_(row.grade, 1),
      team_name: String(row.team_name || ""),
      genre: String(row.genre || ""),
      title: String(row.title || ""),
      participants: String(row.participants || ""),
      perform_order: int_(row.perform_order, 1)
    });
  }
  list.sort(function (a, b) {
    return (a.grade - b.grade) || (a.perform_order - b.perform_order) || (a.id - b.id);
  });
  return list;
}

function readJudges_(hash) {
  const list = [];
  const src = hash || {};
  for (const field of Object.keys(src)) {
    let row;
    try { row = JSON.parse(src[field]); } catch (e) { continue; }
    if (!row || typeof row !== "object") continue;
    const slot = int_(row.slot_no, 0);
    const uid = String(row.user_id || "").trim();
    if (slot <= 0 || uid === "") continue;
    list.push({
      slot_no: slot,
      user_id: uid,
      judge_name: String(row.judge_name || ""),
      joined_at: String(row.joined_at || "")
    });
  }
  return list;
}

function readScores_(hash) {
  const list = [];
  const src = hash || {};
  for (const field of Object.keys(src)) {
    const raw = src[field];
    let row = null;
    try { row = JSON.parse(raw); } catch (e) { row = null; }
    if (!row || typeof row !== "object") {
      const parts = String(field).split(":");
      row = { team_id: parts[0], judge_slot: parts[1], criterion_id: parts[2], score: raw };
    }
    const teamId = int_(row.team_id, 0);
    const slot = int_(row.judge_slot, 0);
    const cid = int_(row.criterion_id, 0);
    if (teamId <= 0 || slot <= 0 || cid <= 0) continue;
    list.push({
      team_id: teamId,
      judge_slot: slot,
      criterion_id: cid,
      score: int_(row.score, 0),
      updated_at: String(row.updated_at || ""),
      key: String(field)
    });
  }
  return list;
}

/* ================================ 상태 조립 ================================ */

function withMe_(raw, uid) {
  const data = buildPublicState_(raw);
  data.me = buildMeState_(raw, uid);
  return data;
}

function withAdminMe_(raw, uid) {
  const data = buildAdminState_(raw);
  data.me = buildMeState_(raw, uid);
  return data;
}

// 공개 상태: 순위·집계 점수·타 심사위원 점수·채점 현황을 일절 내려주지 않는다.
// 단, 채점 마감(scoring_closed=true) 상태에서는 최종 순위·총점·평균·항목 평균을 공개하되
// judge_progress/all_judges_complete 같은 내부 관리용 정보는 계속 관리자 전용으로 남긴다.
function buildPublicState_(raw) {
  const cfg = readConfig_(raw.config);
  if (cfg.scoring_closed) {
    const full = buildAdminState_(raw);
    delete full.judge_progress;
    delete full.all_judges_complete;
    return full;
  }
  const judgeCount = cfg.judge_count;

  const criteria = readCriteria_(raw.criteria);
  let maxTotal = 0;
  for (let i = 0; i < criteria.length; i++) maxTotal += criteria[i].max_score;

  const teams = readTeams_(raw.teams).map(function (t) {
    return {
      id: t.id,
      grade: t.grade,
      team_name: t.team_name,
      genre: t.genre,
      title: t.title,
      participants: t.participants,
      perform_order: t.perform_order
    };
  });

  const judges = readJudges_(raw.judges)
    .filter(function (j) { return j.slot_no <= judgeCount; })
    .sort(function (a, b) { return a.slot_no - b.slot_no; })
    .map(function (j) {
      return { slot_no: j.slot_no, judge_name: j.judge_name, occupied: j.user_id !== "" };
    });

  return {
    ok: true,
    config: {
      festival_title: cfg.festival_title,
      judge_count: cfg.judge_count,
      score_mode: cfg.score_mode,
      scoring_closed: false,
      closed_grades: cfg.closed_grades
    },
    max_total: maxTotal,
    criteria: criteria,
    teams: teams,
    judges: judges
  };
}

// 관리자 전용 전체 상태: 학년별 순위·총점/평균·항목 평균·채점 현황 포함.
function buildAdminState_(raw) {
  const cfg = readConfig_(raw.config);
  const judgeCount = cfg.judge_count;

  const criteria = readCriteria_(raw.criteria);
  const criteriaIds = {};
  let maxTotal = 0;
  for (let i = 0; i < criteria.length; i++) {
    criteriaIds[criteria[i].id] = true;
    maxTotal += criteria[i].max_score;
  }

  const teams = readTeams_(raw.teams);

  const judges = readJudges_(raw.judges)
    .filter(function (j) { return j.slot_no <= judgeCount; })
    .sort(function (a, b) { return a.slot_no - b.slot_no; })
    .map(function (j) {
      return { slot_no: j.slot_no, judge_name: j.judge_name, occupied: j.user_id !== "" };
    });

  const scoreRows = readScores_(raw.scores).filter(function (s) { return s.judge_slot <= judgeCount; });

  // team_id -> judge_slot -> { criterion_id: score }
  const teamJudgeScores = {};
  for (let s = 0; s < scoreRows.length; s++) {
    const row = scoreRows[s];
    if (!teamJudgeScores[row.team_id]) teamJudgeScores[row.team_id] = {};
    if (!teamJudgeScores[row.team_id][row.judge_slot]) teamJudgeScores[row.team_id][row.judge_slot] = {};
    teamJudgeScores[row.team_id][row.judge_slot][row.criterion_id] = row.score;
  }

  for (let t = 0; t < teams.length; t++) {
    const team = teams[t];
    const jMap = teamJudgeScores[team.id] || {};
    const judgeTotals = [];
    const critSums = {};
    const critCounts = {};

    for (let c = 0; c < criteria.length; c++) {
      critSums[criteria[c].id] = 0;
      critCounts[criteria[c].id] = 0;
    }

    const slotKeys = Object.keys(jMap);
    for (let si = 0; si < slotKeys.length; si++) {
      const slotKey = slotKeys[si];
      const cScores = jMap[slotKey];
      const valid = {};
      let validCount = 0;
      const cidKeys = Object.keys(cScores);
      for (let ci = 0; ci < cidKeys.length; ci++) {
        const cidKey = cidKeys[ci];
        if (criteriaIds[cidKey]) {
          valid[cidKey] = cScores[cidKey];
          validCount++;
        }
      }
      if (validCount === 0) continue;

      let total = 0;
      const validKeys = Object.keys(valid);
      for (let v1 = 0; v1 < validKeys.length; v1++) total += Number(valid[validKeys[v1]]);
      judgeTotals.push({ slot_no: Number(slotKey), total: total });

      for (let v2 = 0; v2 < validKeys.length; v2++) {
        const k = validKeys[v2];
        critSums[k] = Number(critSums[k]) + Number(valid[k]);
        critCounts[k] = Number(critCounts[k]) + 1;
      }
    }

    const scoredJudges = judgeTotals.length;
    let sumScore = 0;
    for (let jt = 0; jt < judgeTotals.length; jt++) sumScore += judgeTotals[jt].total;
    const avgScore = scoredJudges > 0 ? round_(sumScore / scoredJudges, 2) : 0.0;

    const critAvgs = {};
    for (let c2 = 0; c2 < criteria.length; c2++) {
      const cid = criteria[c2].id;
      critAvgs[String(cid)] = Number(critCounts[cid]) > 0
        ? round_(Number(critSums[cid]) / Number(critCounts[cid]), 1)
        : 0.0;
    }

    team.scored_judges = scoredJudges;
    team.sum_score = sumScore;
    team.avg_score = avgScore;
    team.display_score = cfg.score_mode === "average" ? avgScore : sumScore;
    team.criteria_avgs = critAvgs;
  }

  // 학년별 순위 (동점은 같은 순위, 다음 순위는 건너뜀)
  for (let g = 1; g <= 3; g++) {
    const gradeTeams = teams.filter(function (x) { return x.grade === g && x.scored_judges > 0; });
    gradeTeams.sort(function (a, b) {
      return (b.display_score - a.display_score) || (b.sum_score - a.sum_score) || (a.perform_order - b.perform_order);
    });

    let prevScore = null;
    let prevRank = 0;
    for (let idx = 0; idx < gradeTeams.length; idx++) {
      const gt = gradeTeams[idx];
      if (prevScore !== null && gt.display_score === prevScore) {
        gt.rank = prevRank;
      } else {
        gt.rank = idx + 1;
        prevRank = idx + 1;
        prevScore = gt.display_score;
      }
    }
    for (let u = 0; u < teams.length; u++) {
      if (teams[u].grade === g && teams[u].scored_judges === 0) teams[u].rank = null;
    }
  }

  // 심사위원별 채점 진행 현황 — 점수 숫자는 노출하지 않고 완료 여부·진행 수·미완료 팀만 내려준다.
  const judgeBySlot = {};
  for (let jp = 0; jp < judges.length; jp++) {
    if (judges[jp].occupied) judgeBySlot[judges[jp].slot_no] = judges[jp];
  }
  const totalTeams = teams.length;
  const hasCriteria = criteria.length > 0;
  const judgeProgress = [];
  let allJudgesComplete = judgeCount > 0 && totalTeams > 0 && hasCriteria;

  function teamSummary_(team) {
    return {
      id: team.id,
      grade: team.grade,
      order_no: team.perform_order,
      class_name: team.team_name,
      title: team.title
    };
  }

  for (let slotNo = 1; slotNo <= judgeCount; slotNo++) {
    const judge = judgeBySlot[slotNo] || null;
    const joined = !!judge;
    let completedTeams = 0;
    const missingTeams = [];

    for (let t = 0; t < teams.length; t++) {
      const team = teams[t];
      let done = false;
      if (joined && hasCriteria) {
        const jScores = teamJudgeScores[team.id] && teamJudgeScores[team.id][slotNo];
        if (jScores) {
          done = true;
          for (let c = 0; c < criteria.length; c++) {
            if (jScores[criteria[c].id] === undefined) {
              done = false;
              break;
            }
          }
        }
      }
      if (done) completedTeams++;
      else missingTeams.push(teamSummary_(team));
    }

    const isComplete = joined && totalTeams > 0 && hasCriteria && completedTeams === totalTeams;
    if (!isComplete) allJudgesComplete = false;

    judgeProgress.push({
      slot_no: slotNo,
      joined: joined,
      name: joined ? (judge.judge_name || "") : null,
      completed_teams: completedTeams,
      total_teams: totalTeams,
      is_complete: isComplete,
      missing_teams: missingTeams
    });
  }

  return {
    ok: true,
    config: {
      festival_title: cfg.festival_title,
      judge_count: cfg.judge_count,
      score_mode: cfg.score_mode,
      scoring_closed: cfg.scoring_closed,
      closed_grades: cfg.closed_grades
    },
    max_total: maxTotal,
    criteria: criteria,
    teams: teams,
    judges: judges,
    judge_progress: judgeProgress,
    all_judges_complete: allJudgesComplete
  };
}

function buildMeState_(raw, uid) {
  const cfg = readConfig_(raw.config);
  const judgeCount = cfg.judge_count;

  const mine = readJudges_(raw.judges).filter(function (j) {
    return j.user_id === uid && j.slot_no <= judgeCount;
  });
  let myJudge = null;
  if (mine.length > 0) {
    mine.sort(function (a, b) { return a.slot_no - b.slot_no; });
    myJudge = { slot_no: mine[0].slot_no, judge_name: mine[0].judge_name };
  }

  const myScores = {};
  if (myJudge) {
    const rows = readScores_(raw.scores).filter(function (s) { return s.judge_slot === myJudge.slot_no; });
    for (let i = 0; i < rows.length; i++) {
      const tid = String(rows[i].team_id);
      if (!myScores[tid]) myScores[tid] = {};
      myScores[tid][String(rows[i].criterion_id)] = rows[i].score;
    }
  }

  return {
    user_id: uid,
    is_owner: false,
    my_judge: myJudge,
    my_scores: myScores
  };
}

/* ================================ 심사위원 ================================ */

const JUDGE_LEAVE_BLOCKED_MESSAGE = "채점 마감 전에는 직접 퇴장할 수 없습니다. 자리 변경은 관리자에게 요청해 주세요.";
const JUDGE_JOIN_CLOSED_MESSAGE = "채점이 마감되어 새로 입장할 수 없습니다. 관리자에게 문의해 주세요.";
const GRADE_CLOSED_SCORE_MESSAGE = "해당 학년의 채점이 마감되어 점수를 저장하거나 수정할 수 없습니다.";
const GRADE_CLOSED_TEAM_MESSAGE = "해당 학년의 채점이 마감되어 참가팀 정보를 수정하거나 삭제할 수 없습니다. 마감을 해제한 뒤 다시 시도해 주세요.";
const GRADE_CLOSED_ADMIN_MESSAGE = "채점이 마감된 학년이 있어 이 작업을 할 수 없습니다. 해당 학년의 마감을 해제한 뒤 다시 시도해 주세요.";

async function judgeJoin_(uid, body) {
  const judgeName = String(body.judge_name || "").trim();
  const requestedSlot = body.slot_no;

  if (!judgeName) return { ok: false, error: "심사위원 이름을 입력해 주세요." };
  if (!uid) return { ok: false, error: "브라우저 식별값이 없습니다. 페이지를 새로고침해 주세요." };

  const results = await redisPipeline_([
    ["HGETALL", KEYS.config],
    ["HGETALL", KEYS.judges]
  ]);
  const cfg = readConfig_(parseHash_(results[0]));
  const judgeCount = cfg.judge_count;
  const judges = readJudges_(parseHash_(results[1]));

  // 채점 마감 후에는 빈 슬롯이 생겨도 새로 입장할 수 없다.
  // (퇴장한 심사위원의 점수가 남아 있는 슬롯을 다른 사람이 물려받지 못하게 보호)
  if (cfg.scoring_closed) {
    return { ok: false, error: JUDGE_JOIN_CLOSED_MESSAGE, _http_status: 403 };
  }

  let existing = null;
  for (let i = 0; i < judges.length; i++) {
    if (judges[i].user_id === uid && judges[i].slot_no <= judgeCount) {
      existing = judges[i];
      break;
    }
  }

  const hasRequested = !(requestedSlot === null || requestedSlot === undefined || String(requestedSlot).trim() === "");

  if (existing) {
    if (hasRequested) {
      const reqSlot = strictInt_(requestedSlot);
      if (reqSlot !== null && reqSlot !== existing.slot_no) {
        return { ok: false, error: "이미 " + existing.slot_no + "번 심사위원으로 입장되어 있어 다른 번호로 중복 입장할 수 없습니다." };
      }
    }
    const updated = {
      slot_no: existing.slot_no,
      user_id: uid,
      judge_name: judgeName,
      joined_at: existing.joined_at || nowIso_()
    };
    await redisCommand_(["HSET", KEYS.judges, String(existing.slot_no), JSON.stringify(updated)]);
    return withMe_(await loadRaw_(), uid);
  }

  const occupied = {};
  for (let j = 0; j < judges.length; j++) {
    if (judges[j].slot_no <= judgeCount) occupied[judges[j].slot_no] = true;
  }

  let targetSlot = null;
  if (hasRequested) {
    const slotInt = strictInt_(requestedSlot);
    if (slotInt === null) return { ok: false, error: "올바른 심사위원 번호가 아닙니다." };
    if (slotInt < 1 || slotInt > judgeCount) return { ok: false, error: "설정된 심사위원 수를 벗어났습니다." };
    if (occupied[slotInt]) {
      return { ok: false, error: slotInt + "번 심사위원 자리는 이미 다른 분이 입장해 중복 입장할 수 없습니다." };
    }
    targetSlot = slotInt;
  } else {
    for (let s2 = 1; s2 <= judgeCount; s2++) {
      if (!occupied[s2]) {
        targetSlot = s2;
        break;
      }
    }
  }

  if (targetSlot === null) {
    return { ok: false, error: "심사위원 정원(" + judgeCount + "명)이 모두 찼습니다. 관리자에게 문의하세요." };
  }

  // 자리 점유는 HSETNX 로 원자적으로 처리한다. 이미 누가 점유했다면 0 이 반환된다.
  const entry = {
    slot_no: targetSlot,
    user_id: uid,
    judge_name: judgeName,
    joined_at: nowIso_()
  };
  const claimed = await redisCommand_(["HSETNX", KEYS.judges, String(targetSlot), JSON.stringify(entry)]);
  if (Number(claimed) !== 1) {
    if (hasRequested) {
      return { ok: false, error: targetSlot + "번 심사위원 자리는 이미 다른 분이 입장해 중복 입장할 수 없습니다." };
    }
    // 자동 배정 중 경합이 났으면 남은 빈자리를 다시 시도한다.
    for (let s3 = 1; s3 <= judgeCount; s3++) {
      if (occupied[s3] || s3 === targetSlot) continue;
      const alt = { slot_no: s3, user_id: uid, judge_name: judgeName, joined_at: nowIso_() };
      const claimed2 = await redisCommand_(["HSETNX", KEYS.judges, String(s3), JSON.stringify(alt)]);
      if (Number(claimed2) === 1) return withMe_(await loadRaw_(), uid);
    }
    return { ok: false, error: "심사위원 정원(" + judgeCount + "명)이 모두 찼습니다. 관리자에게 문의하세요." };
  }

  return withMe_(await loadRaw_(), uid);
}

async function judgeLeave_(uid) {
  const raw = await loadRaw_();

  // 채점 마감 전에는 심사위원이 스스로 퇴장할 수 없다(자리 변경은 관리자가 처리).
  if (!readConfig_(raw.config).scoring_closed) {
    return { ok: false, error: JUDGE_LEAVE_BLOCKED_MESSAGE, _http_status: 403 };
  }

  const judges = readJudges_(raw.judges);
  const mine = judges.filter(function (j) { return j.user_id === uid; });
  if (mine.length === 0) return withMe_(raw, uid);

  // 마감 후 퇴장은 심사위원 자리 점유(judges)만 해제하고,
  // 입력한 점수(scores)는 그대로 보존한다.
  const judgeFields = [];
  const judgeHash = parseHash_(raw.judges);
  for (const field of Object.keys(judgeHash)) {
    let row = null;
    try { row = JSON.parse(judgeHash[field]); } catch (e) { row = null; }
    if (!row || typeof row !== "object") continue;
    if (String(row.user_id || "").trim() === uid) judgeFields.push(String(field));
  }

  if (judgeFields.length > 0) await redisCommand_(["HDEL", KEYS.judges].concat(judgeFields));
  return withMe_(await loadRaw_(), uid);
}

/* ================================ 채점 ================================ */

async function submitScore_(uid, body) {
  const teamId = strictInt_(body.team_id);
  const scoresDict = body.scores;

  if (!teamId || !scoresDict || typeof scoresDict !== "object") {
    return { ok: false, error: "잘못된 채점 요청입니다." };
  }

  const results = await redisPipeline_([
    ["HGETALL", KEYS.config],
    ["HGETALL", KEYS.criteria],
    ["HGETALL", KEYS.teams],
    ["HGETALL", KEYS.judges]
  ]);
  const cfg = readConfig_(parseHash_(results[0]));
  if (cfg.scoring_closed) return scoringClosedError_();
  const judges = readJudges_(parseHash_(results[3]));
  let me = null;
  for (let i = 0; i < judges.length; i++) {
    if (judges[i].user_id === uid && judges[i].slot_no <= cfg.judge_count) {
      me = judges[i];
      break;
    }
  }
  if (!me) {
    return { ok: false, error: "등록된 심사위원만 채점할 수 있습니다. 먼저 심사위원으로 입장해 주세요." };
  }

  const teams = readTeams_(parseHash_(results[2]));
  let targetTeam = null;
  for (let ti = 0; ti < teams.length; ti++) {
    if (teams[ti].id === teamId) { targetTeam = teams[ti]; break; }
  }
  if (!targetTeam) return { ok: false, error: "참가팀을 찾을 수 없습니다." };
  // 학년별 마감: 마감된 학년의 팀은 점수를 저장·수정할 수 없다(HTTP 403).
  if (isGradeClosed_(cfg, targetTeam.grade)) return gradeClosedError_();

  const criteria = readCriteria_(parseHash_(results[1]));
  const critMax = {};
  for (let c = 0; c < criteria.length; c++) critMax[criteria[c].id] = criteria[c].max_score;

  const keys = Object.keys(scoresDict);
  const updates = [];
  const stamp = nowIso_();
  for (let k = 0; k < keys.length; k++) {
    const cid = strictInt_(keys[k]);
    const val = strictInt_(scoresDict[keys[k]]);
    if (cid === null || val === null) return { ok: false, error: "점수는 정수로 입력해 주세요." };
    if (critMax[cid] === undefined) continue;
    if (val < 0 || val > critMax[cid]) {
      return { ok: false, error: "점수는 0점 이상 " + critMax[cid] + "점 이하로 입력해 주세요." };
    }
    updates.push({ cid: cid, val: val });
  }

  if (updates.length > 0) {
    const args = ["HSET", KEYS.scores];
    for (let u = 0; u < updates.length; u++) {
      const field = teamId + ":" + me.slot_no + ":" + updates[u].cid;
      args.push(field);
      args.push(JSON.stringify({
        team_id: teamId,
        judge_slot: me.slot_no,
        criterion_id: updates[u].cid,
        score: updates[u].val,
        updated_at: stamp
      }));
    }
    await redisCommand_(args);
  }

  return withMe_(await loadRaw_(), uid);
}

/* ================================ 관리자 ================================ */

function isAdmin_(cfgHash, pin) {
  if (!pin) return false;
  const cfg = readConfig_(cfgHash);
  return String(cfg.admin_pin) === String(pin);
}

function denyAdmin_() {
  return { ok: false, error: "관리자 권한이 필요합니다." };
}

function denyAdmin403_() {
  return { ok: false, error: "관리자 권한이 필요합니다.", _http_status: 403 };
}

function scoringClosedError_() {
  return { ok: false, error: "채점이 마감되어 점수를 수정할 수 없습니다.", _http_status: 403 };
}

function gradeClosedError_(message) {
  return { ok: false, error: message || GRADE_CLOSED_SCORE_MESSAGE, _http_status: 403 };
}

// 학년별 채점 마감/해제 (관리자 전용).
// 실제 teams 에 존재하는 양의 정수 학년만 허용하며, sanmaru:config 의 closed_grades 키만 갱신한다.
async function setGradeClosed_(pin, body, uid) {
  const results = await redisPipeline_([
    ["HGETALL", KEYS.config],
    ["HGETALL", KEYS.teams]
  ]);
  const cfgHash = parseHash_(results[0]);
  if (!isAdmin_(cfgHash, pin)) return denyAdmin403_();

  const rawVal = typeof body.closed === "string" ? body.closed.trim().toLowerCase() : body.closed;
  let closed = null;
  if (rawVal === true || rawVal === 1 || rawVal === "1" || rawVal === "true") closed = true;
  else if (rawVal === false || rawVal === 0 || rawVal === "0" || rawVal === "false") closed = false;
  if (closed === null) return { ok: false, error: "마감 상태 값이 올바르지 않습니다." };

  const grade = strictInt_(body.grade);
  if (grade === null || grade <= 0) return { ok: false, error: "올바른 학년이 아닙니다." };
  const teams = readTeams_(parseHash_(results[1]));
  const exists = teams.some(function (t) { return t.grade === grade; });
  if (!exists) return { ok: false, error: "해당 학년에는 등록된 참가팀이 없습니다." };

  const current = readConfig_(cfgHash).closed_grades;
  const next = current.filter(function (g) { return g !== grade; });
  if (closed) next.push(grade);
  next.sort(function (a, b) { return a - b; });

  // closed_grades 키만 갱신한다(다른 config 키·다른 해시는 건드리지 않음).
  await redisCommand_(["HSET", KEYS.config, "closed_grades", JSON.stringify(next)]);
  return withAdminMe_(await loadRaw_(), uid);
}

// 채점 마감/해제 (관리자 전용). closed: true → 마감·순위 공개, false → 수정 허용·순위 숨김.
async function setScoringClosed_(pin, body, uid) {
  const cfgHash = parseHash_(await redisCommand_(["HGETALL", KEYS.config]));
  if (!isAdmin_(cfgHash, pin)) return denyAdmin403_();
  const rawVal = typeof body.closed === "string" ? body.closed.trim().toLowerCase() : body.closed;
  let closed = null;
  if (rawVal === true || rawVal === 1 || rawVal === "1" || rawVal === "true") closed = true;
  else if (rawVal === false || rawVal === 0 || rawVal === "0" || rawVal === "false") closed = false;
  if (closed === null) return { ok: false, error: "마감 상태 값이 올바르지 않습니다." };
  await redisCommand_(["HSET", KEYS.config, "scoring_closed", closed ? "1" : "0"]);
  return withAdminMe_(await loadRaw_(), uid);
}

async function adminVerify_(pin) {
  const cfgHash = parseHash_(await redisCommand_(["HGETALL", KEYS.config]));
  if (!isAdmin_(cfgHash, pin)) return { ok: false, error: "관리자 비밀번호가 일치하지 않습니다." };
  return { ok: true };
}

// 관리자 전용 전체 상태 조회(POST 본문의 admin_pin 으로만 인증).
// 비밀번호가 틀리거나 비어 있으면 어떤 집계·순위 데이터도 돌려주지 않는다.
async function adminState_(pin, uid) {
  if (!pin) return { ok: false, error: "관리자 비밀번호가 일치하지 않습니다.", _http_status: 403 };
  const raw = await loadRaw_();
  if (!isAdmin_(raw.config, pin)) return { ok: false, error: "관리자 비밀번호가 일치하지 않습니다.", _http_status: 403 };
  return withAdminMe_(raw, uid);
}

async function adminSettings_(pin, body, uid) {
  const cfgHash = parseHash_(await redisCommand_(["HGETALL", KEYS.config]));
  if (!isAdmin_(cfgHash, pin)) return denyAdmin_();

  const updates = {};

  if (body.festival_title !== undefined && body.festival_title !== null) {
    const title = String(body.festival_title).trim();
    if (title) updates["festival_title"] = title;
  }

  if (body.judge_count !== undefined && body.judge_count !== null && String(body.judge_count).trim() !== "") {
    const jc = strictInt_(body.judge_count);
    if (jc === null) return { ok: false, error: "올바른 심사위원 수를 입력해 주세요." };
    if (jc < 1 || jc > 30) return { ok: false, error: "심사위원 수는 1~30명 사이로 입력해 주세요." };
    updates["judge_count"] = String(jc);
  }

  if (body.score_mode === "average" || body.score_mode === "sum") {
    updates["score_mode"] = body.score_mode;
  }

  const newPin = String(body.new_pin || "").trim();
  if (newPin) updates["admin_pin"] = newPin;

  const keys = Object.keys(updates);
  if (keys.length > 0) {
    const args = ["HSET", KEYS.config];
    for (let i = 0; i < keys.length; i++) args.push(keys[i], String(updates[keys[i]]));
    await redisCommand_(args);
  }

  return withAdminMe_(await loadRaw_(), uid);
}

async function adminCriteria_(pin, body, uid) {
  const results = await redisPipeline_([
    ["HGETALL", KEYS.config],
    ["HGETALL", KEYS.criteria],
    ["HGETALL", KEYS.scores]
  ]);
  const cfgHash = parseHash_(results[0]);
  if (!isAdmin_(cfgHash, pin)) return denyAdmin_();
  // 마감 상태에서는 항목 삭제로 점수가 지워지는 변경을 막는다(수정하려면 마감 해제).
  const critCfg = readConfig_(cfgHash);
  if (critCfg.scoring_closed) return scoringClosedError_();
  // 학년별 마감된 학년이 있으면 항목 변경(삭제 동반)으로 그 학년 점수가 지워질 수 있어 막는다.
  if (hasClosedGrades_(critCfg)) return gradeClosedError_(GRADE_CLOSED_ADMIN_MESSAGE);

  const items = body.criteria;
  if (!items || typeof items.length !== "number" || items.length === 0) {
    return { ok: false, error: "최소 1개 이상의 채점 항목이 필요합니다." };
  }

  const existing = readCriteria_(parseHash_(results[1]));
  const existingIds = {};
  let nextId = 1;
  for (let e = 0; e < existing.length; e++) {
    existingIds[existing[e].id] = true;
    if (existing[e].id >= nextId) nextId = existing[e].id + 1;
  }

  const kept = [];
  const keptIds = {};

  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    const name = String(item.name || "").trim();
    const maxScore = strictInt_(item.max_score === undefined ? 25 : item.max_score);
    if (maxScore === null) return { ok: false, error: "배점은 정수로 입력해 주세요." };
    if (!name || maxScore < 1 || maxScore > 1000) {
      return { ok: false, error: "항목 이름과 1 이상의 배점을 입력해 주세요." };
    }

    const cid = strictInt_(item.id);
    if (cid !== null && existingIds[cid]) {
      kept.push({ id: cid, name: name, max_score: maxScore, sort_order: i + 1 });
      keptIds[cid] = true;
    } else {
      kept.push({ id: nextId, name: name, max_score: maxScore, sort_order: i + 1 });
      keptIds[nextId] = true;
      nextId++;
    }
  }

  // 삭제된 항목에 딸린 점수도 함께 정리
  const removed = {};
  const removedList = [];
  for (let r = 0; r < existing.length; r++) {
    if (!keptIds[existing[r].id]) {
      removed[existing[r].id] = true;
      removedList.push(String(existing[r].id));
    }
  }

  const cmds = [];
  if (removedList.length > 0) cmds.push(["HDEL", KEYS.criteria].concat(removedList));

  const hsetArgs = ["HSET", KEYS.criteria];
  for (let k = 0; k < kept.length; k++) {
    hsetArgs.push(String(kept[k].id), JSON.stringify(kept[k]));
  }
  cmds.push(hsetArgs);

  if (removedList.length > 0) {
    const scoreFields = [];
    const scoreHash = parseHash_(results[2]);
    for (const field of Object.keys(scoreHash)) {
      let row = null;
      try { row = JSON.parse(scoreHash[field]); } catch (e) { row = null; }
      let cid2 = (row && typeof row === "object") ? int_(row.criterion_id, 0) : 0;
      if (!cid2) cid2 = int_(String(field).split(":")[2], 0);
      if (removed[cid2]) scoreFields.push(String(field));
    }
    if (scoreFields.length > 0) cmds.push(["HDEL", KEYS.scores].concat(scoreFields));
  }

  await redisPipeline_(cmds);
  return withAdminMe_(await loadRaw_(), uid);
}

async function adminSaveTeam_(pin, body, uid) {
  const results = await redisPipeline_([
    ["HGETALL", KEYS.config],
    ["HGETALL", KEYS.teams]
  ]);
  const cfgHash = parseHash_(results[0]);
  if (!isAdmin_(cfgHash, pin)) return denyAdmin_();
  const teamCfg = readConfig_(cfgHash);

  const grade = strictInt_(body.grade === undefined ? 1 : body.grade);
  const performOrder = strictInt_(body.perform_order === undefined ? 1 : body.perform_order);
  if (grade === null || performOrder === null) {
    return { ok: false, error: "학년과 출연순서는 숫자로 입력해 주세요." };
  }
  if (grade !== 1 && grade !== 2 && grade !== 3) {
    return { ok: false, error: "학년은 1, 2, 3 중 하나여야 합니다." };
  }

  const teamName = String(body.team_name || "").trim();
  if (!teamName) return { ok: false, error: "참가팀(반) 이름을 입력해 주세요." };

  const genre = String(body.genre || "").trim();
  const title = String(body.title || "").trim();
  const participants = String(body.participants || "").trim();

  const teams = readTeams_(parseHash_(results[1]));
  const teamId = strictInt_(body.id);
  let target = null;
  if (teamId !== null) {
    for (let i = 0; i < teams.length; i++) {
      if (teams[i].id === teamId) {
        target = teams[i];
        break;
      }
    }
  }
  // 마감된 학년의 팀은 수정·학년 이동할 수 없고, 마감된 학년으로 새 팀도 넣을 수 없다.
  if (target && isGradeClosed_(teamCfg, target.grade)) return gradeClosedError_(GRADE_CLOSED_TEAM_MESSAGE);
  if (isGradeClosed_(teamCfg, grade)) return gradeClosedError_(GRADE_CLOSED_TEAM_MESSAGE);

  if (target) {
    target.grade = grade;
    target.team_name = teamName;
    target.genre = genre;
    target.title = title;
    target.participants = participants;
    target.perform_order = performOrder;
  } else {
    let nextId = 1;
    for (let n = 0; n < teams.length; n++) {
      if (teams[n].id >= nextId) nextId = teams[n].id + 1;
    }
    target = {
      id: nextId,
      grade: grade,
      team_name: teamName,
      genre: genre,
      title: title,
      participants: participants,
      perform_order: performOrder
    };
  }

  await redisCommand_(["HSET", KEYS.teams, String(target.id), JSON.stringify(target)]);
  return withAdminMe_(await loadRaw_(), uid);
}

async function adminDeleteTeam_(pin, body, uid) {
  const results = await redisPipeline_([
    ["HGETALL", KEYS.config],
    ["HGETALL", KEYS.scores],
    ["HGETALL", KEYS.teams]
  ]);
  const cfgHash = parseHash_(results[0]);
  if (!isAdmin_(cfgHash, pin)) return denyAdmin_();
  const delCfg = readConfig_(cfgHash);
  if (delCfg.scoring_closed) return scoringClosedError_();

  const teamId = strictInt_(body.id);
  if (teamId === null) return { ok: false, error: "삭제할 팀을 찾을 수 없습니다." }; 
  // 마감된 학년의 팀은 실수로 삭제(점수까지 연쇄 삭제)하지 않도록 막는다.
  const delTeams = readTeams_(parseHash_(results[2]));
  for (let di = 0; di < delTeams.length; di++) {
    if (delTeams[di].id === teamId && isGradeClosed_(delCfg, delTeams[di].grade)) {
      return gradeClosedError_(GRADE_CLOSED_TEAM_MESSAGE);
    }
  }

  const cmds = [["HDEL", KEYS.teams, String(teamId)]];

  const scoreFields = [];
  const scoreHash = parseHash_(results[1]);
  for (const field of Object.keys(scoreHash)) {
    let row = null;
    try { row = JSON.parse(scoreHash[field]); } catch (e) { row = null; }
    let tid = (row && typeof row === "object") ? int_(row.team_id, 0) : 0;
    if (!tid) tid = int_(String(field).split(":")[0], 0);
    if (tid === teamId) scoreFields.push(String(field));
  }
  if (scoreFields.length > 0) cmds.push(["HDEL", KEYS.scores].concat(scoreFields));

  await redisPipeline_(cmds);
  return withAdminMe_(await loadRaw_(), uid);
}

async function adminReorderTeam_(pin, body, uid) {
  const results = await redisPipeline_([
    ["HGETALL", KEYS.config],
    ["HGETALL", KEYS.teams]
  ]);
  const cfgHash = parseHash_(results[0]);
  if (!isAdmin_(cfgHash, pin)) return denyAdmin_();

  const teamId = strictInt_(body.id);
  const direction = String(body.direction || "").toLowerCase();

  const teams = readTeams_(parseHash_(results[1]));
  let target = null;
  for (let i = 0; i < teams.length; i++) {
    if (teams[i].id === teamId) {
      target = teams[i];
      break;
    }
  }
  if (!target) return { ok: false, error: "팀을 찾을 수 없습니다." };

  const gradeTeams = teams
    .filter(function (t) { return t.grade === target.grade; })
    .sort(function (a, b) { return (a.perform_order - b.perform_order) || (a.id - b.id); });

  let idx = -1;
  for (let g = 0; g < gradeTeams.length; g++) {
    if (gradeTeams[g].id === teamId) {
      idx = g;
      break;
    }
  }
  if (idx < 0) return { ok: false, error: "팀을 찾을 수 없습니다." };
  // 마감된 학년의 출연순서는 바꿀 수 없다.
  if (isGradeClosed_(readConfig_(cfgHash), target.grade)) return gradeClosedError_(GRADE_CLOSED_TEAM_MESSAGE);

  const swapIdx = direction === "up" ? idx - 1 : idx + 1;
  if (swapIdx >= 0 && swapIdx < gradeTeams.length) {
    const moved = gradeTeams[idx];
    gradeTeams[idx] = gradeTeams[swapIdx];
    gradeTeams[swapIdx] = moved;

    const args = ["HSET", KEYS.teams];
    for (let n = 0; n < gradeTeams.length; n++) {
      gradeTeams[n].perform_order = n + 1;
      args.push(String(gradeTeams[n].id), JSON.stringify(gradeTeams[n]));
    }
    await redisCommand_(args);
  }

  return withAdminMe_(await loadRaw_(), uid);
}

async function adminResetJudge_(pin, body, uid) {
  const results = await redisPipeline_([
    ["HGETALL", KEYS.config],
    ["HGETALL", KEYS.judges],
    ["HGETALL", KEYS.scores]
  ]);
  const cfgHash = parseHash_(results[0]);
  if (!isAdmin_(cfgHash, pin)) return denyAdmin_();
  const resetCfg = readConfig_(cfgHash);
  if (resetCfg.scoring_closed) return scoringClosedError_();
  // 학년별 마감된 학년의 점수까지 지워지지 않도록 막는다.
  if (hasClosedGrades_(resetCfg)) return gradeClosedError_(GRADE_CLOSED_ADMIN_MESSAGE);

  const slotRaw = body.slot_no;
  const isAll = String(slotRaw).toLowerCase() === "all";
  const slotInt = strictInt_(slotRaw);
  if (!isAll && slotInt === null) return { ok: false, error: "올바른 심사위원 번호가 아닙니다." };

  const cmds = [];
  if (isAll) {
    cmds.push(["DEL", KEYS.judges]);
    cmds.push(["DEL", KEYS.scores]);
  } else {
    const judgeFields = [];
    const judgeHash = parseHash_(results[1]);
    for (const field of Object.keys(judgeHash)) {
      let row = null;
      try { row = JSON.parse(judgeHash[field]); } catch (e) { row = null; }
      let slot = (row && typeof row === "object") ? int_(row.slot_no, 0) : 0;
      if (!slot) slot = int_(field, 0);
      if (slot === slotInt) judgeFields.push(String(field));
    }
    if (judgeFields.length > 0) cmds.push(["HDEL", KEYS.judges].concat(judgeFields));

    const scoreFields = [];
    const scoreHash = parseHash_(results[2]);
    for (const field of Object.keys(scoreHash)) {
      let row = null;
      try { row = JSON.parse(scoreHash[field]); } catch (e) { row = null; }
      let slot = (row && typeof row === "object") ? int_(row.judge_slot, 0) : 0;
      if (!slot) slot = int_(String(field).split(":")[1], 0);
      if (slot === slotInt) scoreFields.push(String(field));
    }
    if (scoreFields.length > 0) cmds.push(["HDEL", KEYS.scores].concat(scoreFields));
  }

  if (cmds.length > 0) await redisPipeline_(cmds);
  return withAdminMe_(await loadRaw_(), uid);
}

/* ================================ 숫자 · 시간 유틸 ================================ */

function int_(value, fallback) {
  const n = parseInt(String(value), 10);
  return isNaN(n) ? fallback : n;
}

function strictInt_(value) {
  if (typeof value === "number") {
    return isFinite(value) && Math.floor(value) === value ? value : null;
  }
  if (typeof value === "string") {
    const s = value.trim();
    if (!/^-?\d+$/.test(s)) return null;
    return parseInt(s, 10);
  }
  return null;
}

function round_(value, digits) {
  const f = Math.pow(10, digits);
  return Math.round(value * f) / f;
}

function nowIso_() {
  return new Date().toISOString();
}

/* ================================ 요청 처리 ================================ */

async function readJsonBody_(req) {
  let raw = req.body;
  if (raw === undefined || raw === null) {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      raw = Buffer.concat(chunks).toString("utf8");
    } catch (e) {
      return {};
    }
  }
  if (Buffer.isBuffer(raw)) raw = raw.toString("utf8");
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return {};
    try {
      const parsed = JSON.parse(s);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (e) {
      return null;
    }
  }
  if (typeof raw === "object") return raw;
  return {};
}

async function handleAction_(method, params, body) {
  const action = String(body.action || params.action || "state").trim();
  const uid = String(body.user_id || params.uid || params.user_id || "").trim();
  const pin = String(body.admin_pin || "").trim();

  await ensureSeeded_();

  try {
    switch (action) {
      case "load":
        return buildPublicState_(await loadRaw_());
      case "state":
        return withMe_(await loadRaw_(), uid);
      case "judge/join":
        return await judgeJoin_(uid, body);
      case "judge/leave":
        return await judgeLeave_(uid);
      case "score":
        return await submitScore_(uid, body);
      case "admin_state":
        return await adminState_(pin, uid);
      case "set_scoring_closed":
        return await setScoringClosed_(pin, body, uid);
      case "set_grade_closed":
        return await setGradeClosed_(pin, body, uid);
      case "admin/verify":
        return await adminVerify_(pin);
      case "admin/settings":
        return await adminSettings_(pin, body, uid);
      case "admin/criteria":
        return await adminCriteria_(pin, body, uid);
      case "admin/team":
        return await adminSaveTeam_(pin, body, uid);
      case "admin/team/delete":
        return await adminDeleteTeam_(pin, body, uid);
      case "admin/team/reorder":
        return await adminReorderTeam_(pin, body, uid);
      case "admin/judge/reset":
        return await adminResetJudge_(pin, body, uid);
      default:
        return { ok: false, error: "알 수 없는 요청입니다: " + action };
    }
  } catch (err) {
    return { ok: false, error: "서버 처리 중 오류가 발생했습니다. (" + (err && err.message ? err.message : err) + ")" };
  }
}

async function handler(req, res) {
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, max-age=0",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type"
  };

  if (String(req.method || "").toUpperCase() === "OPTIONS") {
    res.writeHead(204, headers);
    res.end();
    return;
  }

  const send = function (obj, status) {
    try {
      res.writeHead(status || 200, headers);
      res.end(JSON.stringify(obj));
    } catch (e) {
      // 응답 중 오류는 무시
    }
  };

  try {
    const method = String(req.method || "GET").toUpperCase();
    const urlObj = new URL(req.url || "/api", "https://sanmaru-festival-judge.vercel.app");
    const params = {};
    urlObj.searchParams.forEach(function (value, key) { params[key] = value; });

    let body = {};
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      body = await readJsonBody_(req);
      if (body === null) {
        send({ ok: false, error: "요청 본문을 읽을 수 없습니다." });
        return;
      }
    }

    const result = await handleAction_(method, params, body);
    let httpStatus = 200;
    if (result && typeof result === "object" && Object.prototype.hasOwnProperty.call(result, "_http_status")) {
      httpStatus = result._http_status;
      delete result._http_status;
    }
    send(result, httpStatus);
  } catch (err) {
    try { console.error("[sanmaru-api] error:", err); } catch (e) {}
    send({ ok: false, error: "서버 처리 중 오류가 발생했습니다. (" + (err && err.message ? err.message : err) + ")" });
  }
}

module.exports = handler;
module.exports.handler = handler;
module.exports._internal = {
  _resetSeedCache_: function () { seedChecked_ = false; },
  KEYS: KEYS,
  SEED_CONFIG: SEED_CONFIG,
  SEED_CRITERIA: SEED_CRITERIA,
  SEED_TEAMS: SEED_TEAMS,
  handleAction_: handleAction_,
  buildPublicState_: buildPublicState_,
  buildAdminState_: buildAdminState_,
  withAdminMe_: withAdminMe_,
  adminState_: adminState_,
  setScoringClosed_: setScoringClosed_,
  setGradeClosed_: setGradeClosed_,
  scoringClosedError_: scoringClosedError_,
  gradeClosedError_: gradeClosedError_,
  isGradeClosed_: isGradeClosed_,
  hasClosedGrades_: hasClosedGrades_,
  parseClosedGrades_: parseClosedGrades_,
  readConfig_: readConfig_,
  readCriteria_: readCriteria_,
  readTeams_: readTeams_,
  readJudges_: readJudges_,
  readScores_: readScores_,
  parseHash_: parseHash_
};

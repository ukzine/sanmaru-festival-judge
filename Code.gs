/**
 * 산마루축제 장기자랑 채점표 — Google Apps Script 백엔드
 *
 * 사용법
 *  1. 구글 스프레드시트를 새로 만들고 [확장 프로그램] → [Apps Script] 를 엽니다.
 *  2. 이 파일(Code.gs) 내용을 통째로 붙여넣고 저장합니다.
 *  3. [배포] → [새 배포] → 유형: 웹 앱
 *     - 설명: 산마루축제 채점표 API (아무거나)
 *     - 실행 주체: 나
 *     - 액세스 권한: 모든 사용자
 *  4. 배포 후 나오는 "웹 앱 URL"(.../exec)을 config.js 에 넣거나 앱의 설정 화면에 입력합니다.
 *
 * 시트는 처음 요청이 들어올 때 자동으로 만들어지고 기본값으로 채워집니다.
 *  - config   : key / value (festival_title, judge_count, admin_pin, score_mode)
 *  - criteria : id / name / max_score / sort_order
 *  - teams    : id / grade / team_name / genre / title / participants / perform_order
 *  - judges   : slot_no / user_id / judge_name / joined_at
 *  - scores   : team_id / judge_slot / criterion_id / score / updated_at
 */

var SHEET_DEFS = {
  config: ["key", "value"],
  criteria: ["id", "name", "max_score", "sort_order"],
  teams: ["id", "grade", "team_name", "genre", "title", "participants", "perform_order"],
  judges: ["slot_no", "user_id", "judge_name", "joined_at"],
  scores: ["team_id", "judge_slot", "criterion_id", "score", "updated_at"]
};

var BUSY_MESSAGE = "다른 요청이 처리 중입니다. 잠시 후 다시 시도해 주세요.";

/* ================================ 진입점 ================================ */

function doGet(e) {
  return handleRequest_(e, "GET");
}

function doPost(e) {
  return handleRequest_(e, "POST");
}

function handleRequest_(e, method) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  initIfNeeded_(ss);

  var params = (e && e.parameter) ? e.parameter : {};
  var body = {};

  if (method === "POST") {
    var raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "";
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch (err) {
        return json_({ ok: false, error: "요청 본문을 읽을 수 없습니다." });
      }
    }
  }

  var action = String(body.action || params.action || "state").trim();
  var uid = String(body.user_id || params.uid || params.user_id || "").trim();
  var pin = String(body.admin_pin || "").trim();

  try {
    switch (action) {
      case "load":
        return json_(buildPublicState_(ss));
      case "state":
        return json_(withMe_(ss, uid));
      case "admin_state":
        return json_(adminState_(ss, pin, uid));
      case "set_scoring_closed":
        return json_(setScoringClosed_(ss, pin, body, uid));
      case "set_grade_closed":
        return json_(setGradeClosed_(ss, pin, body, uid));
      case "judge/join":
        return json_(judgeJoin_(ss, uid, body));
      case "judge/leave":
        return json_(judgeLeave_(ss, uid));
      case "score":
        return json_(submitScore_(ss, uid, body));
      case "admin/verify":
        return json_(adminVerify_(ss, pin));
      case "admin/settings":
        return json_(adminSettings_(ss, pin, body, uid));
      case "admin/criteria":
        return json_(adminCriteria_(ss, pin, body, uid));
      case "admin/team":
        return json_(adminSaveTeam_(ss, pin, body, uid));
      case "admin/team/delete":
        return json_(adminDeleteTeam_(ss, pin, body, uid));
      case "admin/team/reorder":
        return json_(adminReorderTeam_(ss, pin, body, uid));
      case "admin/judge/reset":
        return json_(adminResetJudge_(ss, pin, body, uid));
      default:
        return json_({ ok: false, error: "알 수 없는 요청입니다: " + action });
    }
  } catch (err) {
    return json_({ ok: false, error: "서버 처리 중 오류가 발생했습니다. (" + err + ")" });
  }
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

/* ================================ 시트 유틸 ================================ */

function sheetOf_(ss, name) {
  var sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    var headers = SHEET_DEFS[name];
    sheet.getRange(1, 1, 1, headers.length).setValues([headers.slice()]);
  }
  return sheet;
}

function readTable_(ss, name) {
  var headers = SHEET_DEFS[name];
  var values = sheetOf_(ss, name).getDataRange().getValues();
  var rows = [];
  if (!values || values.length === 0) return rows;

  var start = 0;
  var first = values[0] || [];
  if (String(first[0]) === String(headers[0])) start = 1;

  for (var r = start; r < values.length; r++) {
    var line = values[r] || [];
    var obj = {};
    var hasValue = false;
    for (var c = 0; c < headers.length; c++) {
      var v = line[c];
      if (v === null || typeof v === "undefined" || v === "") {
        obj[headers[c]] = "";
      } else {
        obj[headers[c]] = v;
        hasValue = true;
      }
    }
    if (hasValue) rows.push(obj);
  }
  return rows;
}

function writeTable_(ss, name, rows) {
  var headers = SHEET_DEFS[name];
  var sheet = sheetOf_(ss, name);
  var out = [headers.slice()];
  for (var r = 0; r < rows.length; r++) {
    var line = [];
    for (var c = 0; c < headers.length; c++) {
      var v = rows[r][headers[c]];
      line.push(v === null || typeof v === "undefined" ? "" : v);
    }
    out.push(line);
  }
  sheet.clearContents();
  sheet.getRange(1, 1, out.length, headers.length).setValues(out);
}

function ensureAllSheets_(ss) {
  for (var name in SHEET_DEFS) {
    if (SHEET_DEFS.hasOwnProperty(name)) sheetOf_(ss, name);
  }
}

/* ================================ 초기화 · 기본값 ================================ */

function initIfNeeded_(ss) {
  var configRows = readTable_(ss, "config");
  var criteriaRows = readTable_(ss, "criteria");
  var teamRows = readTable_(ss, "teams");
  if (configRows.length > 0 && criteriaRows.length > 0 && teamRows.length > 0) return;

  var lock = LockService.getScriptLock();
  var locked = false;
  try {
    locked = lock.tryLock(15000);
  } catch (err) {
    locked = false;
  }

  try {
    ensureAllSheets_(ss);
    if (readTable_(ss, "config").length === 0) seedConfig_(ss);
    if (readTable_(ss, "criteria").length === 0) seedCriteria_(ss);
    if (readTable_(ss, "teams").length === 0) seedTeams_(ss);
  } finally {
    if (locked) {
      try { lock.releaseLock(); } catch (err) {}
    }
  }
}

function seedConfig_(ss) {
  writeTable_(ss, "config", [
    { key: "festival_title", value: "대경중학교 산마루축제 장기자랑" },
    { key: "judge_count", value: "5" },
    { key: "admin_pin", value: "1234" },
    { key: "score_mode", value: "sum" }
  ]);
}

function seedCriteria_(ss) {
  writeTable_(ss, "criteria", [
    { id: 1, name: "완성도·실력", max_score: 30, sort_order: 1 },
    { id: 2, name: "무대매너·표현력", max_score: 30, sort_order: 2 },
    { id: 3, name: "창의성·구성", max_score: 20, sort_order: 3 },
    { id: 4, name: "관객 호응도", max_score: 20, sort_order: 4 }
  ]);
}

function seedTeams_(ss) {
  writeTable_(ss, "teams", [
    { id: 1, grade: 1, team_name: "1학년 1반", genre: "댄스", title: "Magnetic + Supernova 메들리", participants: "김서연, 박지우 외 5명", perform_order: 1 },
    { id: 2, grade: 1, team_name: "1학년 3반", genre: "밴드", title: "한 페이지가 될 수 있게", participants: "이준호, 최민재 외 3명", perform_order: 2 },
    { id: 3, grade: 2, team_name: "2학년 2반", genre: "보컬", title: "밤양갱 (어쿠스틱 편곡)", participants: "정하은, 윤도현", perform_order: 1 },
    { id: 4, grade: 2, team_name: "2학년 4반", genre: "댄스", title: "고민중독 퍼포먼스", participants: "강태양 외 6명", perform_order: 2 },
    { id: 5, grade: 3, team_name: "3학년 1반", genre: "밴드", title: "사건의 지평선", participants: "송유진, 한결 외 4명", perform_order: 1 },
    { id: 6, grade: 3, team_name: "3학년 5반", genre: "꽁트·퍼포먼스", title: "대경중 3년의 기록", participants: "오지훈 외 7명", perform_order: 2 }
  ]);
}

/* ================================ 읽기 ================================ */

// closed_grades 값(JSON 배열 "[1,2]" 또는 쉼표 구분 "1,2")을 양의 정수 배열(정렬·중복 제거)로 파싱한다.
// 키가 없거나 비어 있으면 [] — 모든 학년 채점 가능(기존 시트 마이그레이션 불필요).
function parseClosedGrades_(value) {
  if (value === undefined || value === null) return [];
  var items = [];
  if (Array.isArray(value)) {
    items = value;
  } else {
    var s = String(value).trim();
    if (!s) return [];
    if (s.charAt(0) === "[") {
      try {
        var parsed = JSON.parse(s);
        if (Array.isArray(parsed)) items = parsed;
      } catch (e) {
        items = [];
      }
    } else {
      items = s.split(",");
    }
  }
  var seen = {};
  for (var i = 0; i < items.length; i++) {
    var g = strictInt_(items[i]);
    if (g !== null && g > 0) seen[g] = true;
  }
  var out = [];
  for (var k in seen) {
    if (seen.hasOwnProperty(k)) out.push(Number(k));
  }
  out.sort(function (a, b) { return a - b; });
  return out;
}

function readConfig_(ss) {
  var rows = readTable_(ss, "config");
  var map = {};
  for (var i = 0; i < rows.length; i++) map[String(rows[i].key)] = String(rows[i].value);

  var jc = int_(map["judge_count"], 5);
  if (jc < 1) jc = 1;
  var mode = map["score_mode"] === "sum" ? "sum" : "average";
  var pin = (map["admin_pin"] === undefined || map["admin_pin"] === "") ? "1234" : String(map["admin_pin"]);
  var closedRaw = String(map["scoring_closed"] === undefined ? "" : map["scoring_closed"]).trim().toLowerCase();

  return {
    festival_title: map["festival_title"] || "학교 축제 장기자랑",
    judge_count: jc,
    score_mode: mode,
    admin_pin: pin,
    // 키가 없으면 기본값 false(채점 진행 중) — 기존 시트 마이그레이션 불필요.
    scoring_closed: closedRaw === "1" || closedRaw === "true",
    // 학년별 채점 마감 목록 (정렬·중복 제거된 양의 정수 배열). 키가 없으면 [] — 모든 학년 채점 가능.
    closed_grades: parseClosedGrades_(map["closed_grades"])
  };
}

// 해당 학년이 마감 상태인가 (전체 마감이면 모든 학년 마감으로 취급).
function isGradeClosed_(cfg, grade) {
  if (!cfg) return false;
  if (cfg.scoring_closed) return true;
  var g = strictInt_(grade);
  if (g === null || g <= 0) return false;
  var list = cfg.closed_grades || [];
  return list.indexOf(g) >= 0;
}

// 학년별 마감된 학년이 하나라도 있는가 (전체 마감 포함).
function hasClosedGrades_(cfg) {
  if (!cfg) return false;
  if (cfg.scoring_closed) return true;
  return (cfg.closed_grades || []).length > 0;
}

function setConfig_(ss, key, value) {
  var rows = readTable_(ss, "config");
  var found = false;
  for (var i = 0; i < rows.length; i++) {
    if (String(rows[i].key) === String(key)) {
      rows[i].value = value;
      found = true;
      break;
    }
  }
  if (!found) rows.push({ key: key, value: value });
  writeTable_(ss, "config", rows);
}

function readCriteria_(ss) {
  var rows = readTable_(ss, "criteria");
  var list = [];
  for (var i = 0; i < rows.length; i++) {
    var id = int_(rows[i].id, 0);
    if (id <= 0) continue;
    list.push({
      id: id,
      name: String(rows[i].name || ""),
      max_score: int_(rows[i].max_score, 0),
      sort_order: int_(rows[i].sort_order, 0)
    });
  }
  list.sort(function (a, b) {
    return (a.sort_order - b.sort_order) || (a.id - b.id);
  });
  return list;
}

function readTeams_(ss) {
  var rows = readTable_(ss, "teams");
  var list = [];
  for (var i = 0; i < rows.length; i++) {
    var id = int_(rows[i].id, 0);
    if (id <= 0) continue;
    list.push({
      id: id,
      grade: int_(rows[i].grade, 1),
      team_name: String(rows[i].team_name || ""),
      genre: String(rows[i].genre || ""),
      title: String(rows[i].title || ""),
      participants: String(rows[i].participants || ""),
      perform_order: int_(rows[i].perform_order, 1)
    });
  }
  list.sort(function (a, b) {
    return (a.grade - b.grade) || (a.perform_order - b.perform_order) || (a.id - b.id);
  });
  return list;
}

function readJudges_(ss) {
  var rows = readTable_(ss, "judges");
  var list = [];
  for (var i = 0; i < rows.length; i++) {
    var slot = int_(rows[i].slot_no, 0);
    var uid = String(rows[i].user_id || "").trim();
    if (slot <= 0 || uid === "") continue;
    list.push({
      slot_no: slot,
      user_id: uid,
      judge_name: String(rows[i].judge_name || ""),
      joined_at: String(rows[i].joined_at || "")
    });
  }
  return list;
}

function readScores_(ss) {
  var rows = readTable_(ss, "scores");
  var list = [];
  for (var i = 0; i < rows.length; i++) {
    var teamId = int_(rows[i].team_id, 0);
    var slot = int_(rows[i].judge_slot, 0);
    var cid = int_(rows[i].criterion_id, 0);
    if (teamId <= 0 || slot <= 0 || cid <= 0) continue;
    list.push({
      team_id: teamId,
      judge_slot: slot,
      criterion_id: cid,
      score: int_(rows[i].score, 0),
      updated_at: String(rows[i].updated_at || "")
    });
  }
  return list;
}

/* ================================ 쓰기 ================================ */

function writeConfig_(ss, cfg) {
  writeTable_(ss, "config", [
    { key: "festival_title", value: cfg.festival_title },
    { key: "judge_count", value: String(cfg.judge_count) },
    { key: "admin_pin", value: cfg.admin_pin },
    { key: "score_mode", value: cfg.score_mode }
  ]);
}

function writeCriteria_(ss, list) {
  writeTable_(ss, "criteria", list.map(function (c) {
    return { id: c.id, name: c.name, max_score: c.max_score, sort_order: c.sort_order };
  }));
}

function writeTeams_(ss, list) {
  writeTable_(ss, "teams", list.map(function (t) {
    return {
      id: t.id,
      grade: t.grade,
      team_name: t.team_name,
      genre: t.genre,
      title: t.title,
      participants: t.participants,
      perform_order: t.perform_order
    };
  }));
}

function writeJudges_(ss, list) {
  writeTable_(ss, "judges", list.map(function (j) {
    return { slot_no: j.slot_no, user_id: j.user_id, judge_name: j.judge_name, joined_at: j.joined_at || "" };
  }));
}

function writeScores_(ss, list) {
  writeTable_(ss, "scores", list.map(function (s) {
    return {
      team_id: s.team_id,
      judge_slot: s.judge_slot,
      criterion_id: s.criterion_id,
      score: s.score,
      updated_at: s.updated_at || ""
    };
  }));
}

/* ================================ 상태 조립 ================================ */

function withMe_(ss, uid) {
  var data = buildPublicState_(ss);
  data.me = buildMeState_(ss, uid);
  return data;
}

function withAdminMe_(ss, uid) {
  var data = buildAdminState_(ss);
  data.me = buildMeState_(ss, uid);
  return data;
}

// 공개 상태: 평소에는 순위·집계 점수·타 심사위원 점수·채점 현황을 일절 내려주지 않는다.
// 단, 채점 마감(scoring_closed=true) 상태에서는 최종 순위·총점·평균·항목 평균을 공개하되
// judge_progress/all_judges_complete 같은 내부 관리용 정보는 계속 관리자 전용으로 남긴다.
function buildPublicState_(ss) {
  var cfg = readConfig_(ss);
  if (cfg.scoring_closed) {
    var full = buildAdminState_(ss);
    delete full.judge_progress;
    delete full.all_judges_complete;
    return full;
  }
  var judgeCount = cfg.judge_count;

  var criteria = readCriteria_(ss);
  var maxTotal = 0;
  for (var i = 0; i < criteria.length; i++) {
    maxTotal += criteria[i].max_score;
  }

  var teams = readTeams_(ss).map(function (t) {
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

  var judges = readJudges_(ss)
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
function buildAdminState_(ss) {
  var cfg = readConfig_(ss);
  var judgeCount = cfg.judge_count;

  var criteria = readCriteria_(ss);
  var criteriaIds = {};
  var maxTotal = 0;
  for (var i = 0; i < criteria.length; i++) {
    criteriaIds[criteria[i].id] = true;
    maxTotal += criteria[i].max_score;
  }

  var teams = readTeams_(ss);

  var judges = readJudges_(ss)
    .filter(function (j) { return j.slot_no <= judgeCount; })
    .sort(function (a, b) { return a.slot_no - b.slot_no; })
    .map(function (j) {
      return { slot_no: j.slot_no, judge_name: j.judge_name, occupied: j.user_id !== "" };
    });

  var scoreRows = readScores_(ss).filter(function (s) { return s.judge_slot <= judgeCount; });

  // team_id -> judge_slot -> { criterion_id: score }
  var teamJudgeScores = {};
  for (var s = 0; s < scoreRows.length; s++) {
    var row = scoreRows[s];
    if (!teamJudgeScores[row.team_id]) teamJudgeScores[row.team_id] = {};
    if (!teamJudgeScores[row.team_id][row.judge_slot]) teamJudgeScores[row.team_id][row.judge_slot] = {};
    teamJudgeScores[row.team_id][row.judge_slot][row.criterion_id] = row.score;
  }

  for (var t = 0; t < teams.length; t++) {
    var team = teams[t];
    var jMap = teamJudgeScores[team.id] || {};
    var judgeTotals = [];
    var critSums = {};
    var critCounts = {};

    for (var c = 0; c < criteria.length; c++) {
      critSums[criteria[c].id] = 0;
      critCounts[criteria[c].id] = 0;
    }

    for (var slotKey in jMap) {
      if (!jMap.hasOwnProperty(slotKey)) continue;
      var cScores = jMap[slotKey];
      var valid = {};
      var validCount = 0;
      for (var cidKey in cScores) {
        if (!cScores.hasOwnProperty(cidKey)) continue;
        if (criteriaIds[cidKey]) {
          valid[cidKey] = cScores[cidKey];
          validCount++;
        }
      }
      if (validCount === 0) continue;

      var total = 0;
      for (var v1 in valid) {
        if (valid.hasOwnProperty(v1)) total += Number(valid[v1]);
      }
      judgeTotals.push({ slot_no: Number(slotKey), total: total });

      for (var v2 in valid) {
        if (!valid.hasOwnProperty(v2)) continue;
        critSums[v2] = Number(critSums[v2]) + Number(valid[v2]);
        critCounts[v2] = Number(critCounts[v2]) + 1;
      }
    }

    var scoredJudges = judgeTotals.length;
    var sumScore = 0;
    for (var jt = 0; jt < judgeTotals.length; jt++) sumScore += judgeTotals[jt].total;
    var avgScore = scoredJudges > 0 ? round_(sumScore / scoredJudges, 2) : 0.0;

    var critAvgs = {};
    for (var c2 = 0; c2 < criteria.length; c2++) {
      var cid = criteria[c2].id;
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
  for (var g = 1; g <= 3; g++) {
    var gradeTeams = teams.filter(function (x) { return x.grade === g && x.scored_judges > 0; });
    gradeTeams.sort(function (a, b) {
      return (b.display_score - a.display_score) || (b.sum_score - a.sum_score) || (a.perform_order - b.perform_order);
    });

    var prevScore = null;
    var prevRank = 0;
    for (var idx = 0; idx < gradeTeams.length; idx++) {
      var gt = gradeTeams[idx];
      if (prevScore !== null && gt.display_score === prevScore) {
        gt.rank = prevRank;
      } else {
        gt.rank = idx + 1;
        prevRank = idx + 1;
        prevScore = gt.display_score;
      }
    }
    for (var u = 0; u < teams.length; u++) {
      if (teams[u].grade === g && teams[u].scored_judges === 0) teams[u].rank = null;
    }
  }

  // 심사위원별 채점 진행 현황 — 점수 숫자는 노출하지 않고 완료 여부·진행 수·미완료 팀만 내려준다.
  var judgeBySlot = {};
  for (var jp = 0; jp < judges.length; jp++) {
    if (judges[jp].occupied) judgeBySlot[judges[jp].slot_no] = judges[jp];
  }
  var totalTeams = teams.length;
  var hasCriteria = criteria.length > 0;
  var judgeProgress = [];
  var allJudgesComplete = judgeCount > 0 && totalTeams > 0 && hasCriteria;

  function teamSummary_(team) {
    return {
      id: team.id,
      grade: team.grade,
      order_no: team.perform_order,
      class_name: team.team_name,
      title: team.title
    };
  }

  for (var slotNo = 1; slotNo <= judgeCount; slotNo++) {
    var judge = judgeBySlot[slotNo] || null;
    var joined = !!judge;
    var completedTeams = 0;
    var missingTeams = [];

    for (var t = 0; t < teams.length; t++) {
      var team = teams[t];
      var done = false;
      if (joined && hasCriteria) {
        var jScores = teamJudgeScores[team.id] && teamJudgeScores[team.id][slotNo];
        if (jScores) {
          done = true;
          for (var c = 0; c < criteria.length; c++) {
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

    var isComplete = joined && totalTeams > 0 && hasCriteria && completedTeams === totalTeams;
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

function buildMeState_(ss, uid) {
  var cfg = readConfig_(ss);
  var judgeCount = cfg.judge_count;

  var mine = readJudges_(ss).filter(function (j) {
    return j.user_id === uid && j.slot_no <= judgeCount;
  });
  var myJudge = null;
  if (mine.length > 0) {
    mine.sort(function (a, b) { return a.slot_no - b.slot_no; });
    myJudge = { slot_no: mine[0].slot_no, judge_name: mine[0].judge_name };
  }

  var myScores = {};
  if (myJudge) {
    var rows = readScores_(ss).filter(function (s) { return s.judge_slot === myJudge.slot_no; });
    for (var i = 0; i < rows.length; i++) {
      var tid = String(rows[i].team_id);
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

var JUDGE_LEAVE_BLOCKED_MESSAGE = "채점 마감 전에는 직접 퇴장할 수 없습니다. 자리 변경은 관리자에게 요청해 주세요.";
var JUDGE_JOIN_CLOSED_MESSAGE = "채점이 마감되어 새로 입장할 수 없습니다. 관리자에게 문의해 주세요.";
var GRADE_CLOSED_SCORE_MESSAGE = "해당 학년의 채점이 마감되어 점수를 저장하거나 수정할 수 없습니다.";
var GRADE_CLOSED_TEAM_MESSAGE = "해당 학년의 채점이 마감되어 참가팀 정보를 수정하거나 삭제할 수 없습니다. 마감을 해제한 뒤 다시 시도해 주세요.";
var GRADE_CLOSED_ADMIN_MESSAGE = "채점이 마감된 학년이 있어 이 작업을 할 수 없습니다. 해당 학년의 마감을 해제한 뒤 다시 시도해 주세요.";

function judgeJoin_(ss, uid, body) {
  var judgeName = String(body.judge_name || "").trim();
  var requestedSlot = body.slot_no;

  if (!judgeName) return { ok: false, error: "심사위원 이름을 입력해 주세요." };
  if (!uid) return { ok: false, error: "브라우저 식별값이 없습니다. 페이지를 새로고침해 주세요." };

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: BUSY_MESSAGE };

  try {
    var cfg = readConfig_(ss);
    var judgeCount = cfg.judge_count;
    var judges = readJudges_(ss);

    // 채점 마감 후에는 빈 슬롯이 생겨도 새로 입장할 수 없다.
    // (퇴장한 심사위원의 점수가 남아 있는 슬롯을 다른 사람이 물려받지 못하게 보호)
    if (cfg.scoring_closed) {
      return { ok: false, error: JUDGE_JOIN_CLOSED_MESSAGE };
    }

    var existing = null;
    for (var i = 0; i < judges.length; i++) {
      if (judges[i].user_id === uid && judges[i].slot_no <= judgeCount) {
        existing = judges[i];
        break;
      }
    }

    var hasRequested = !(requestedSlot === null || requestedSlot === undefined || String(requestedSlot).trim() === "");

    if (existing) {
      if (hasRequested) {
        var reqSlot = strictInt_(requestedSlot);
        if (reqSlot !== null && reqSlot !== existing.slot_no) {
          return { ok: false, error: "이미 " + existing.slot_no + "번 심사위원으로 입장되어 있어 다른 번호로 중복 입장할 수 없습니다." };
        }
      }
      existing.judge_name = judgeName;
      writeJudges_(ss, judges);
      return withMe_(ss, uid);
    }

    var occupied = {};
    for (var j = 0; j < judges.length; j++) {
      if (judges[j].slot_no <= judgeCount) occupied[judges[j].slot_no] = true;
    }

    var targetSlot = null;
    if (hasRequested) {
      var slotInt = strictInt_(requestedSlot);
      if (slotInt === null) return { ok: false, error: "올바른 심사위원 번호가 아닙니다." };
      if (slotInt < 1 || slotInt > judgeCount) return { ok: false, error: "설정된 심사위원 수를 벗어났습니다." };
      if (occupied[slotInt]) {
        return { ok: false, error: slotInt + "번 심사위원 자리는 이미 다른 분이 입장해 중복 입장할 수 없습니다." };
      }
      targetSlot = slotInt;
    } else {
      for (var s2 = 1; s2 <= judgeCount; s2++) {
        if (!occupied[s2]) {
          targetSlot = s2;
          break;
        }
      }
    }

    if (targetSlot === null) {
      return { ok: false, error: "심사위원 정원(" + judgeCount + "명)이 모두 찼습니다. 관리자에게 문의하세요." };
    }

    judges.push({
      slot_no: targetSlot,
      user_id: uid,
      judge_name: judgeName,
      joined_at: nowIso_()
    });
    writeJudges_(ss, judges);

    return withMe_(ss, uid);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

function judgeLeave_(ss, uid) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: BUSY_MESSAGE };

  try {
    // 채점 마감 전에는 심사위원이 스스로 퇴장할 수 없다(자리 변경은 관리자가 처리).
    if (!readConfig_(ss).scoring_closed) {
      return { ok: false, error: JUDGE_LEAVE_BLOCKED_MESSAGE };
    }

    var judges = readJudges_(ss);
    var mine = judges.filter(function (j) { return j.user_id === uid; });
    if (mine.length === 0) return withMe_(ss, uid);

    // 마감 후 퇴장은 심사위원 자리 점유(judges 시트)만 해제하고,
    // 입력한 점수(scores 시트)는 그대로 보존한다.
    writeJudges_(ss, judges.filter(function (j) { return j.user_id !== uid; }));

    return withMe_(ss, uid);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

/* ================================ 채점 ================================ */

function submitScore_(ss, uid, body) {
  var teamId = strictInt_(body.team_id);
  var scoresDict = body.scores;

  if (!teamId || !scoresDict || typeof scoresDict !== "object") {
    return { ok: false, error: "잘못된 채점 요청입니다." };
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: BUSY_MESSAGE };

  try {
    var cfg = readConfig_(ss);
    if (cfg.scoring_closed) return scoringClosedError_();
    var judges = readJudges_(ss);
    var me = null;
    for (var i = 0; i < judges.length; i++) {
      if (judges[i].user_id === uid && judges[i].slot_no <= cfg.judge_count) {
        me = judges[i];
        break;
      }
    }
    if (!me) {
      return { ok: false, error: "등록된 심사위원만 채점할 수 있습니다. 먼저 심사위원으로 입장해 주세요." };
    }

    var teams = readTeams_(ss);
    var targetTeam = null;
    for (var ti = 0; ti < teams.length; ti++) {
      if (teams[ti].id === teamId) { targetTeam = teams[ti]; break; }
    }
    if (!targetTeam) return { ok: false, error: "참가팀을 찾을 수 없습니다." };
    // 학년별 마감: 마감된 학년의 팀은 점수를 저장·수정할 수 없다.
    if (isGradeClosed_(cfg, targetTeam.grade)) return gradeClosedError_();

    var criteria = readCriteria_(ss);
    var critMax = {};
    for (var c = 0; c < criteria.length; c++) critMax[criteria[c].id] = criteria[c].max_score;

    var allScores = readScores_(ss);
    var keys = Object.keys(scoresDict);

    for (var k = 0; k < keys.length; k++) {
      var cid = strictInt_(keys[k]);
      var val = strictInt_(scoresDict[keys[k]]);
      if (cid === null || val === null) return { ok: false, error: "점수는 정수로 입력해 주세요." };
      if (critMax[cid] === undefined) continue;
      if (val < 0 || val > critMax[cid]) {
        return { ok: false, error: "점수는 0점 이상 " + critMax[cid] + "점 이하로 입력해 주세요." };
      }

      var updated = false;
      for (var s = 0; s < allScores.length; s++) {
        if (allScores[s].team_id === teamId && allScores[s].judge_slot === me.slot_no && allScores[s].criterion_id === cid) {
          allScores[s].score = val;
          allScores[s].updated_at = nowIso_();
          updated = true;
          break;
        }
      }
      if (!updated) {
        allScores.push({
          team_id: teamId,
          judge_slot: me.slot_no,
          criterion_id: cid,
          score: val,
          updated_at: nowIso_()
        });
      }
    }

    writeScores_(ss, allScores);
    return withMe_(ss, uid);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

/* ================================ 관리자 ================================ */

function isAdmin_(ss, pin) {
  if (!pin) return false;
  var cfg = readConfig_(ss);
  return String(cfg.admin_pin) === String(pin);
}

function denyAdmin_() {
  return { ok: false, error: "관리자 권한이 필요합니다." };
}

function adminVerify_(ss, pin) {
  if (!isAdmin_(ss, pin)) return { ok: false, error: "관리자 비밀번호가 일치하지 않습니다." };
  return { ok: true };
}

function scoringClosedError_() {
  return { ok: false, error: "채점이 마감되어 점수를 수정할 수 없습니다." };
}

function gradeClosedError_(message) {
  return { ok: false, error: message || GRADE_CLOSED_SCORE_MESSAGE };
}

// 학년별 채점 마감/해제 (관리자 전용).
// 실제 teams 에 존재하는 양의 정수 학년만 허용하며, config 시트의 closed_grades 키만 갱신한다.
function setGradeClosed_(ss, pin, body, uid) {
  if (!isAdmin_(ss, pin)) return denyAdmin_();

  var rawVal = typeof body.closed === "string" ? body.closed.trim().toLowerCase() : body.closed;
  var closed = null;
  if (rawVal === true || rawVal === 1 || rawVal === "1" || rawVal === "true") closed = true;
  else if (rawVal === false || rawVal === 0 || rawVal === "0" || rawVal === "false") closed = false;
  if (closed === null) return { ok: false, error: "마감 상태 값이 올바르지 않습니다." };

  var grade = strictInt_(body.grade);
  if (grade === null || grade <= 0) return { ok: false, error: "올바른 학년이 아닙니다." };

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: BUSY_MESSAGE };
  try {
    var teams = readTeams_(ss);
    var exists = false;
    for (var i = 0; i < teams.length; i++) {
      if (teams[i].grade === grade) { exists = true; break; }
    }
    if (!exists) return { ok: false, error: "해당 학년에는 등록된 참가팀이 없습니다." };

    var current = readConfig_(ss).closed_grades;
    var next = [];
    for (var j = 0; j < current.length; j++) {
      if (current[j] !== grade) next.push(current[j]);
    }
    if (closed) next.push(grade);
    next.sort(function (a, b) { return a - b; });

    setConfig_(ss, "closed_grades", JSON.stringify(next));
    return withAdminMe_(ss, uid);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

// 관리자 전용 전체 상태 조회(POST 본문의 admin_pin 으로만 인증).
// 비밀번호가 틀리거나 비어 있으면 어떤 집계·순위 데이터도 돌려주지 않는다.
function adminState_(ss, pin, uid) {
  if (!pin) return { ok: false, error: "관리자 비밀번호가 일치하지 않습니다." };
  if (!isAdmin_(ss, pin)) return { ok: false, error: "관리자 비밀번호가 일치하지 않습니다." };
  return withAdminMe_(ss, uid);
}

// 채점 마감/해제 (관리자 전용). closed: true → 마감·순위 공개, false → 수정 허용·순위 숨김.
function setScoringClosed_(ss, pin, body, uid) {
  if (!isAdmin_(ss, pin)) return denyAdmin_();
  var rawVal = typeof body.closed === "string" ? body.closed.trim().toLowerCase() : body.closed;
  var closed = null;
  if (rawVal === true || rawVal === 1 || rawVal === "1" || rawVal === "true") closed = true;
  else if (rawVal === false || rawVal === 0 || rawVal === "0" || rawVal === "false") closed = false;
  if (closed === null) return { ok: false, error: "마감 상태 값이 올바르지 않습니다." };

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: BUSY_MESSAGE };
  try {
    setConfig_(ss, "scoring_closed", closed ? "1" : "0");
    return withAdminMe_(ss, uid);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

function adminSettings_(ss, pin, body, uid) {
  if (!isAdmin_(ss, pin)) return denyAdmin_();

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: BUSY_MESSAGE };

  try {
    if (body.festival_title !== undefined && body.festival_title !== null) {
      var title = String(body.festival_title).trim();
      if (title) setConfig_(ss, "festival_title", title);
    }

    if (body.judge_count !== undefined && body.judge_count !== null && String(body.judge_count).trim() !== "") {
      var jc = strictInt_(body.judge_count);
      if (jc === null) return { ok: false, error: "올바른 심사위원 수를 입력해 주세요." };
      if (jc < 1 || jc > 30) return { ok: false, error: "심사위원 수는 1~30명 사이로 입력해 주세요." };
      setConfig_(ss, "judge_count", String(jc));
    }

    if (body.score_mode === "average" || body.score_mode === "sum") {
      setConfig_(ss, "score_mode", body.score_mode);
    }

    var newPin = String(body.new_pin || "").trim();
    if (newPin) setConfig_(ss, "admin_pin", newPin);

    return withAdminMe_(ss, uid);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

function adminCriteria_(ss, pin, body, uid) {
  if (!isAdmin_(ss, pin)) return denyAdmin_();
  // 마감 상태에서는 항목 삭제로 점수가 지워지는 변경을 막는다(수정하려면 마감 해제).
  var critCfg = readConfig_(ss);
  if (critCfg.scoring_closed) return scoringClosedError_();
  // 학년별 마감된 학년이 있으면 항목 변경(삭제 동반)으로 그 학년 점수가 지워질 수 있어 막는다.
  if (hasClosedGrades_(critCfg)) return gradeClosedError_(GRADE_CLOSED_ADMIN_MESSAGE);

  var items = body.criteria;
  if (!items || typeof items.length !== "number" || items.length === 0) {
    return { ok: false, error: "최소 1개 이상의 채점 항목이 필요합니다." };
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: BUSY_MESSAGE };

  try {
    var existing = readCriteria_(ss);
    var existingIds = {};
    var nextId = 1;
    for (var e = 0; e < existing.length; e++) {
      existingIds[existing[e].id] = true;
      if (existing[e].id >= nextId) nextId = existing[e].id + 1;
    }

    var kept = [];
    var keptIds = {};

    for (var i = 0; i < items.length; i++) {
      var item = items[i] || {};
      var name = String(item.name || "").trim();
      var maxScore = strictInt_(item.max_score === undefined ? 25 : item.max_score);

      if (maxScore === null) return { ok: false, error: "배점은 정수로 입력해 주세요." };
      if (!name || maxScore < 1 || maxScore > 1000) {
        return { ok: false, error: "항목 이름과 1 이상의 배점을 입력해 주세요." };
      }

      var cid = strictInt_(item.id);
      if (cid !== null && existingIds[cid]) {
        kept.push({ id: cid, name: name, max_score: maxScore, sort_order: i + 1 });
        keptIds[cid] = true;
      } else {
        kept.push({ id: nextId, name: name, max_score: maxScore, sort_order: i + 1 });
        keptIds[nextId] = true;
        nextId++;
      }
    }

    // 삭제된 항목에 딸린 점수도 함께 정리 (원본 앱의 ON DELETE CASCADE 와 동일)
    var removed = {};
    for (var r = 0; r < existing.length; r++) {
      if (!keptIds[existing[r].id]) removed[existing[r].id] = true;
    }

    writeCriteria_(ss, kept);
    var hasRemoved = Object.keys(removed).length > 0;
    if (hasRemoved) {
      writeScores_(ss, readScores_(ss).filter(function (s) { return !removed[s.criterion_id]; }));
    }

    return withAdminMe_(ss, uid);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

function adminSaveTeam_(ss, pin, body, uid) {
  if (!isAdmin_(ss, pin)) return denyAdmin_();

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: BUSY_MESSAGE };

  try {
    var grade = strictInt_(body.grade === undefined ? 1 : body.grade);
    var performOrder = strictInt_(body.perform_order === undefined ? 1 : body.perform_order);
    if (grade === null || performOrder === null) {
      return { ok: false, error: "학년과 출연순서는 숫자로 입력해 주세요." };
    }
    if (grade !== 1 && grade !== 2 && grade !== 3) {
      return { ok: false, error: "학년은 1, 2, 3 중 하나여야 합니다." };
    }

    var teamName = String(body.team_name || "").trim();
    if (!teamName) return { ok: false, error: "참가팀(반) 이름을 입력해 주세요." };

    var genre = String(body.genre || "").trim();
    var title = String(body.title || "").trim();
    var participants = String(body.participants || "").trim();

    var teams = readTeams_(ss);
    var teamId = strictInt_(body.id);
    var found = false;
    var existingTarget = null;
    if (teamId !== null) {
      for (var i = 0; i < teams.length; i++) {
        if (teams[i].id === teamId) {
          existingTarget = teams[i];
          break;
        }
      }
    }
    // 마감된 학년의 팀은 수정·학년 이동할 수 없고, 마감된 학년으로 새 팀도 넣을 수 없다.
    var saveCfg = readConfig_(ss);
    if (existingTarget && isGradeClosed_(saveCfg, existingTarget.grade)) return gradeClosedError_(GRADE_CLOSED_TEAM_MESSAGE);
    if (isGradeClosed_(saveCfg, grade)) return gradeClosedError_(GRADE_CLOSED_TEAM_MESSAGE);

    if (existingTarget) {
      for (var i2 = 0; i2 < teams.length; i2++) {
        if (teams[i2].id === teamId) {
          teams[i2].grade = grade;
          teams[i2].team_name = teamName;
          teams[i2].genre = genre;
          teams[i2].title = title;
          teams[i2].participants = participants;
          teams[i2].perform_order = performOrder;
          found = true;
          break;
        }
      }
    }

    if (!found) {
      var nextId = 1;
      for (var n = 0; n < teams.length; n++) {
        if (teams[n].id >= nextId) nextId = teams[n].id + 1;
      }
      teams.push({
        id: nextId,
        grade: grade,
        team_name: teamName,
        genre: genre,
        title: title,
        participants: participants,
        perform_order: performOrder
      });
    }

    writeTeams_(ss, teams);
    return withAdminMe_(ss, uid);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

function adminDeleteTeam_(ss, pin, body, uid) {
  if (!isAdmin_(ss, pin)) return denyAdmin_();
  var delCfg = readConfig_(ss);
  if (delCfg.scoring_closed) return scoringClosedError_();

  var teamId = strictInt_(body.id);
  if (teamId === null) return { ok: false, error: "삭제할 팀을 찾을 수 없습니다." };

  // 마감된 학년의 팀은 실수로 삭제(점수까지 연쇄 삭제)하지 않도록 막는다.
  var delTeams = readTeams_(ss);
  for (var di = 0; di < delTeams.length; di++) {
    if (delTeams[di].id === teamId && isGradeClosed_(delCfg, delTeams[di].grade)) {
      return gradeClosedError_(GRADE_CLOSED_TEAM_MESSAGE);
    }
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: BUSY_MESSAGE };

  try {
    writeTeams_(ss, readTeams_(ss).filter(function (t) { return t.id !== teamId; }));
    // 팀 삭제 시 그 팀의 점수도 함께 삭제 (원본 앱의 ON DELETE CASCADE 와 동일)
    writeScores_(ss, readScores_(ss).filter(function (s) { return s.team_id !== teamId; }));
    return withAdminMe_(ss, uid);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

function adminReorderTeam_(ss, pin, body, uid) {
  if (!isAdmin_(ss, pin)) return denyAdmin_();

  var teamId = strictInt_(body.id);
  var direction = String(body.direction || "").toLowerCase();

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: BUSY_MESSAGE };

  try {
    var teams = readTeams_(ss);
    var target = null;
    for (var i = 0; i < teams.length; i++) {
      if (teams[i].id === teamId) {
        target = teams[i];
        break;
      }
    }
    if (!target) return { ok: false, error: "팀을 찾을 수 없습니다." };

    var gradeTeams = teams
      .filter(function (t) { return t.grade === target.grade; })
      .sort(function (a, b) { return (a.perform_order - b.perform_order) || (a.id - b.id); });

    var idx = -1;
    for (var g = 0; g < gradeTeams.length; g++) {
      if (gradeTeams[g].id === teamId) {
        idx = g;
        break;
      }
    }
    if (idx < 0) return { ok: false, error: "팀을 찾을 수 없습니다." };
    // 마감된 학년의 출연순서는 바꿀 수 없다.
    if (isGradeClosed_(readConfig_(ss), target.grade)) return gradeClosedError_(GRADE_CLOSED_TEAM_MESSAGE);

    var swapIdx = direction === "up" ? idx - 1 : idx + 1;
    if (swapIdx >= 0 && swapIdx < gradeTeams.length) {
      var moved = gradeTeams[idx];
      gradeTeams[idx] = gradeTeams[swapIdx];
      gradeTeams[swapIdx] = moved;

      for (var n = 0; n < gradeTeams.length; n++) {
        gradeTeams[n].perform_order = n + 1;
      }
      writeTeams_(ss, teams);
    }

    return withAdminMe_(ss, uid);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

function adminResetJudge_(ss, pin, body, uid) {
  if (!isAdmin_(ss, pin)) return denyAdmin_();
  var resetCfg = readConfig_(ss);
  if (resetCfg.scoring_closed) return scoringClosedError_();
  // 학년별 마감된 학년의 점수까지 지워지지 않도록 막는다.
  if (hasClosedGrades_(resetCfg)) return gradeClosedError_(GRADE_CLOSED_ADMIN_MESSAGE);

  var slotRaw = body.slot_no;
  var isAll = String(slotRaw).toLowerCase() === "all";
  var slotInt = strictInt_(slotRaw);
  if (!isAll && slotInt === null) return { ok: false, error: "올바른 심사위원 번호가 아닙니다." };

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return { ok: false, error: BUSY_MESSAGE };

  try {
    if (isAll) {
      writeJudges_(ss, []);
      writeScores_(ss, []);
    } else {
      writeJudges_(ss, readJudges_(ss).filter(function (j) { return j.slot_no !== slotInt; }));
      writeScores_(ss, readScores_(ss).filter(function (s) { return s.judge_slot !== slotInt; }));
    }
    return withAdminMe_(ss, uid);
  } finally {
    try { lock.releaseLock(); } catch (err) {}
  }
}

/* ================================ 숫자 · 시간 유틸 ================================ */

function int_(value, fallback) {
  var n = parseInt(String(value), 10);
  return isNaN(n) ? fallback : n;
}

function strictInt_(value) {
  if (typeof value === "number") {
    return isFinite(value) && Math.floor(value) === value ? value : null;
  }
  if (typeof value === "string") {
    var s = value.trim();
    if (!/^-?\d+$/.test(s)) return null;
    return parseInt(s, 10);
  }
  return null;
}

function round_(value, digits) {
  var f = Math.pow(10, digits);
  return Math.round(value * f) / f;
}

function nowIso_() {
  return new Date().toISOString();
}

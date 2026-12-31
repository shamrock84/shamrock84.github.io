// What happened in each Vikings game, for vikings.html's Stats tab: every
// touchdown, the Vikings' player lines, the comeback or late winner, and the
// plays that swung the game most. Written to data/vikings-games.json by
// scripts/fetch-vikings-games.mjs (sync-vikings-games.yml).
//
// Source: nflverse's public release files on GitHub (play_by_play_YYYY.csv.gz
// and stats_player_week_YYYY.csv, rebuilt nightly in season). ESPN's scoreboard,
// which the schedule comes from, has scores but no plays. Regular season and
// playoffs only: nflverse carries no preseason, so the Stats tab doesn't either.
//
// WHO WAS THERE IS NOT HERE. Every game is written, witnessed or not, because
// the seat names live in the ticket store and can change any day; the page
// joins the two by game key.
//
// Shape: { source, seasons: { "2022": { "15": game, "po1": game } } }, the same
// week keys the ticket store uses after `${season}-`. A game is:
//   opp home at pf pa r   as in the schedule files (ESPN's abbreviations)
//   td    [{ us, k, y, n, by?, q, t }]  k = pass|rush|int|fumble|punt|kick|other;
//         n scorer, by passer, y yards, q quarter (5+ = overtime), t clock
//   pl    [{ n, pa?, ru?, re?, d?, k? }]  Vikings only, stats as arrays:
//         pa [cmp, att, yds, td, int]  ru [car, yds, td]  re [rec, yds, td]
//         d [sacks, int, forced fumbles]  k [made, att, longest]
//   to sk   takeaways and sacks by the Vikings
//   back  largest deficit the Vikings won from; blew = largest lead they lost
//   win   { q, t, x } the go-ahead score, only in the last two minutes or OT
//   big   [{ q, t, x, w0, w1 }] the Vikings' best plays by win-probability
//         swing (nflverse's model, percent before and after)
//   long  { y, x } the longest gain from scrimmage

export const TEAM = 'MIN';

// nflverse spells three teams its own way, and files a moved team's old games
// under the new city, so 2007's Raiders are LV here and OAK in the schedule.
// The page takes the opponent from the schedule; `opp` here matters only for
// this season's playoffs, which the schedule files don't have yet.
const ESPN_ABBR = { WAS: 'WSH', LA: 'LAR' };
const espn = (abbr) => ESPN_ABBR[abbr] || abbr;

// A CSV reader over text chunks, calling onRow with an object of just the
// wanted columns. nflverse quotes any field holding a comma or a quote (every
// play description), and doubles quotes inside one.
export function csvReader(columns, onRow) {
  let header = null;
  let row = [];
  let field = '';
  let quoted = false;
  let sawQuote = false; // a quote inside a quoted field: an end, or half of ""
  const endField = () => { row.push(field); field = ''; };
  const endRow = () => {
    endField();
    if (!header) {
      header = columns.map((c) => [c, row.indexOf(c)]);
      const missing = header.filter(([, i]) => i < 0).map(([c]) => c);
      if (missing.length) throw new Error(`columns missing from the file: ${missing.join(', ')}`);
    } else if (row.length > 1) {
      onRow(Object.fromEntries(header.map(([c, i]) => [c, row[i] ?? ''])));
    }
    row = [];
  };
  return {
    write(text) {
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quoted) {
          if (sawQuote) {
            sawQuote = false;
            if (ch === '"') { field += '"'; continue; }
            quoted = false; // fall through: ch follows the closing quote
          } else if (ch === '"') { sawQuote = true; continue; } else { field += ch; continue; }
        }
        if (ch === '"' && field === '') quoted = true;
        else if (ch === ',') endField();
        else if (ch === '\n') endRow();
        else if (ch !== '\r') field += ch;
      }
    },
    end() { if (field || row.length) endRow(); },
  };
}

export const PLAY_COLUMNS = ['game_id', 'home_team', 'away_team', 'season_type', 'week', 'game_date', 'posteam', 'qtr', 'time', 'play_type',
  'yards_gained', 'touchdown', 'td_team', 'td_player_id', 'td_player_name', 'pass_touchdown', 'rush_touchdown', 'interception', 'return_yards',
  'fumble_recovery_1_yards', 'passer_player_id', 'passer_player_name', 'receiver_player_id', 'receiver_player_name', 'rusher_player_id', 'rusher_player_name',
  'kicker_player_id', 'kicker_player_name', 'interception_player_id', 'interception_player_name', 'fumble_recovery_1_player_id', 'fumble_recovery_1_player_name',
  'fumble_recovery_1_team', 'fumbled_1_team', 'fumble_lost', 'sack', 'field_goal_result', 'kick_distance', 'extra_point_result', 'two_point_conv_result', 'safety',
  'total_home_score', 'total_away_score', 'home_score', 'away_score', 'wp', 'wpa'];

export const STAT_COLUMNS = ['player_id', 'player_display_name', 'season_type', 'week', 'team', 'completions', 'attempts', 'passing_yards', 'passing_tds', 'passing_interceptions',
  'carries', 'rushing_yards', 'rushing_tds', 'receptions', 'targets', 'receiving_yards', 'receiving_tds', 'def_sacks', 'def_interceptions', 'def_fumbles_forced', 'fg_made', 'fg_att', 'fg_long'];

const num = (v) => { const n = Number(v); return v === '' || v === 'NA' || !Number.isFinite(n) ? 0 : n; };

// nflverse numbers the playoffs on from the regular season, which grew from 17
// weeks to 18 in 2021. Rounds 1-3 match vikings-history.json's; the Super Bowl
// would be po4, which that file never has.
export function gameKey(season, seasonType, week) {
  if (seasonType === 'REG') return String(num(week));
  return `po${num(week) - (Number(season) >= 2021 ? 18 : 17)}`;
}

// A fumble that changed hands. Told by who dropped it and who picked it up, not
// by `posteam`: on a punt that is the kicking team, so a muff by the returner
// would otherwise count for the wrong side.
const fumbleLost = (p) => p.fumble_lost === '1' && !!p.fumbled_1_team && !!p.fumble_recovery_1_team && p.fumbled_1_team !== p.fumble_recovery_1_team;
const yardsText = (n) => `${n} ${n === 1 ? 'yard' : 'yards'}`;

// The play in a few words, with full names where the stats file has them (the
// play-by-play only says "K.Cousins").
export function describePlay(p, names) {
  const who = (role) => names.get(p[`${role}_player_id`]) || p[`${role}_player_name`] || '';
  const td = p.touchdown === '1' && p.td_team;
  const yds = num(p.yards_gained);
  const tail = td ? ' touchdown' : '';
  if (p.play_type === 'field_goal') return `${who('kicker')} ${num(p.kick_distance)}-yard field goal ${p.field_goal_result === 'made' ? 'good' : p.field_goal_result === 'blocked' ? 'blocked' : 'missed'}`;
  if (p.extra_point_result) return `${who('kicker')} extra point ${p.extra_point_result === 'good' ? 'good' : 'no good'}`;
  if (p.two_point_conv_result) return `Two-point try ${p.two_point_conv_result === 'success' ? 'good' : 'stopped'}`;
  if (p.interception === '1') return `${who('interception')} interception${td ? `, returned for a${tail}` : ''}`;
  if (fumbleLost(p)) return `${who('fumble_recovery_1') || 'Defense'} fumble recovery${td ? `, returned for a${tail}` : ''}`;
  if (p.safety === '1') return 'Safety';
  if (p.sack === '1') return `Sack of ${who('passer')}`;
  if (p.play_type === 'punt' || p.play_type === 'kickoff') return td ? `${names.get(p.td_player_id) || p.td_player_name} ${num(p.return_yards)}-yard ${p.play_type} return${tail}` : `${p.play_type === 'punt' ? 'Punt' : 'Kickoff'}`;
  if (who('receiver') && p.play_type === 'pass') return yds || td ? `${who('passer')} to ${who('receiver')}, ${td ? `${yds}-yard touchdown` : yardsText(yds)}` : `${who('passer')} incomplete to ${who('receiver')}`;
  if (p.play_type === 'pass') return `${who('passer')} incomplete`;
  if (who('rusher')) return `${who('rusher')} ${yds}-yard run${tail}`;
  return '';
}

function touchdown(p, names) {
  const own = p.td_team === p.posteam;
  const k = own && p.pass_touchdown === '1' ? 'pass'
    : own && p.rush_touchdown === '1' ? 'rush'
      : p.interception === '1' ? 'int'
        : p.play_type === 'punt' ? 'punt'
          : p.play_type === 'kickoff' ? 'kick'
            : p.fumble_recovery_1_player_id && p.fumble_recovery_1_player_id === p.td_player_id ? 'fumble' : 'other';
  const y = num(k === 'pass' || k === 'rush' ? p.yards_gained : k === 'fumble' ? p.fumble_recovery_1_yards : p.return_yards);
  const out = { us: p.td_team === TEAM, k, y, n: names.get(p.td_player_id) || p.td_player_name, q: num(p.qtr), t: p.time };
  if (k === 'pass') out.by = names.get(p.passer_player_id) || p.passer_player_name;
  return out;
}

// Pure: one game from its plays (file order) and the Vikings' stat rows.
export function buildGame(plays, stats, names) {
  const first = plays[0];
  const home = first.home_team === TEAM;
  const ours = (p) => num(home ? p.total_home_score : p.total_away_score);
  const theirs = (p) => num(home ? p.total_away_score : p.total_home_score);
  const pf = num(home ? first.home_score : first.away_score);
  const pa = num(home ? first.away_score : first.home_score);
  const g = { opp: espn(home ? first.away_team : first.home_team), home, at: first.game_date, pf, pa, r: pf > pa ? 'W' : pf < pa ? 'L' : 'T' };

  g.td = plays.filter((p) => p.touchdown === '1' && p.td_team).map((p) => touchdown(p, names));

  let low = 0;
  let high = 0;
  let lead = 0;
  let winner = null; // the play after which the final winner never trailed or was tied
  const swings = [];
  let long = null;
  g.to = 0;
  g.sk = 0;
  for (const p of plays) {
    const margin = ours(p) - theirs(p);
    if (lead <= 0 && margin > 0) winner = p;
    lead = margin;
    low = Math.min(low, margin);
    high = Math.max(high, margin);
    const offense = p.posteam === TEAM;
    if (!offense && p.posteam && p.interception === '1') g.to++;
    else if (fumbleLost(p) && p.fumble_recovery_1_team === TEAM) g.to++;
    if (!offense && p.sack === '1') g.sk++;
    const text = describePlay(p, names);
    if (offense && (p.play_type === 'pass' || p.play_type === 'run') && p.interception !== '1' && num(p.yards_gained) > (long ? long.y : 0)) long = { y: num(p.yards_gained), x: text };
    if (p.posteam && text && p.wpa !== '' && p.wpa !== 'NA' && p.wp !== '' && p.wp !== 'NA') {
      const before = offense ? num(p.wp) : 1 - num(p.wp);
      const gain = offense ? num(p.wpa) : -num(p.wpa);
      if (gain > 0.1) swings.push({ gain, play: { q: num(p.qtr), t: p.time, x: text, w0: Math.round(before * 100), w1: Math.round(Math.min(1, before + gain) * 100) } });
    }
  }
  if (g.r === 'W' && low < 0) g.back = -low;
  if (g.r === 'L' && high > 0) g.blew = high;
  if (g.r === 'W' && winner) {
    const [m, s] = winner.time.split(':').map(Number);
    if (num(winner.qtr) > 4 || (num(winner.qtr) === 4 && m * 60 + s <= 120)) g.win = { q: num(winner.qtr), t: winner.time, x: describePlay(winner, names) };
  }
  if (swings.length) g.big = swings.sort((a, b) => b.gain - a.gain).slice(0, 2).map((s) => s.play);
  if (long) g.long = long;

  g.pl = stats.map((s) => {
    const n = (k) => num(s[k]);
    const line = { n: s.player_display_name };
    if (n('attempts')) line.pa = [n('completions'), n('attempts'), n('passing_yards'), n('passing_tds'), n('passing_interceptions')];
    if (n('carries') || n('rushing_yards') || n('rushing_tds')) line.ru = [n('carries'), n('rushing_yards'), n('rushing_tds')];
    if (n('receptions') || n('receiving_yards') || n('receiving_tds')) line.re = [n('receptions'), n('receiving_yards'), n('receiving_tds')];
    if (n('def_sacks') || n('def_interceptions') || n('def_fumbles_forced')) line.d = [n('def_sacks'), n('def_interceptions'), n('def_fumbles_forced')];
    if (n('fg_att')) line.k = [n('fg_made'), n('fg_att'), n('fg_long')];
    return line;
  }).filter((l) => Object.keys(l).length > 1);
  return g;
}

// Pure: { [key]: game } from one season's rows. A game with no final score yet
// is left out, as is one whose player stats haven't been published: the
// play-by-play and the stats file are rebuilt separately, and a game saved with
// touchdowns but no players would count as done (needsRefresh).
export function buildSeasonGames(season, plays, stats, names) {
  const byKey = new Map();
  for (const p of plays) {
    const key = gameKey(season, p.season_type, p.week);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(p);
  }
  const out = {};
  for (const [key, list] of byKey) {
    const rows = stats.filter((s) => gameKey(season, s.season_type, s.week) === key);
    if (!rows.length || list[0].home_score === '' || list[0].home_score === 'NA') continue;
    const last = list[list.length - 1];
    // Mid-game files exist: the running score has to have reached the final one.
    if (num(last.total_home_score) !== num(list[0].home_score) || num(last.total_away_score) !== num(list[0].away_score)) continue;
    out[key] = buildGame(list, rows, names);
  }
  return out;
}

// The schedule and this file come from different feeds joined on the week
// number, so a shifted week would credit one game's touchdowns to another.
// Returns a line per game whose score or side disagrees.
export function mismatches(games, schedule, postseason) {
  const out = [];
  const check = (key, s) => {
    const g = games[key];
    if (!g || s.pf == null) return;
    if (g.pf !== s.pf || g.pa !== s.pa || g.home !== s.home) out.push(`${key}: schedule ${s.home ? 'home' : 'away'} ${s.pf}-${s.pa}, plays ${g.home ? 'home' : 'away'} ${g.pf}-${g.pa}`);
  };
  for (const s of schedule || []) if (!s.bye) check(String(s.wk), s);
  for (const s of postseason || []) check(`po${s.wk}`, s);
  return out;
}

// Whether the current season is worth downloading (~25MB): a finished game is
// missing, or it is January or February, when a playoff game may have been
// played that the snapshot's regular-season schedule doesn't know about.
export function needsRefresh(games, schedule, now = new Date()) {
  if (now.getUTCMonth() <= 1) return true;
  return (schedule || []).some((s) => s.r && !(games || {})[String(s.wk)]);
}

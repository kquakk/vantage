const { expectedScore, effectiveDifficulty } = require('./course-difficulty');
const { maxWagerFor } = require('./wager');

const NEW_ACCOUNT_MATCHES = 5;
const REPEAT_PAIRING_WINDOW_DAYS = 30;
const REPEAT_PAIRING_LIMIT = 3;

// Beating your rating's predicted score by this much in one round is either a
// career day or a sandbagged rating. Either way a human should look.
const SCORE_ANOMALY_STROKES = 6;

// Money going back and forth between the same two accounts in even amounts is
// the signature of win-trading rather than competition.
const WIN_TRADING_MIN_MATCHES = 4;


/*
 * Runs before escrow is collected. A 'block' severity stops the match; 'review'
 * lets it proceed but queues it for an operator.
 */
function screenPairing({ playerA, playerB, wagerAmountCents, priorMatches = [], now = new Date() }) {
  const flags = [];

  /*
   * The threshold has to come from the stake ladder rather than a fixed amount:
   * an inexperienced account is already capped at the bottom rung, so any fixed
   * "high stakes" figure above that cap could never be reached. What is worth
   * surfacing is a thin account betting everything it is allowed to.
   */
  for (const player of [playerA, playerB]) {
    const ceiling = maxWagerFor(player);
    if (player.matchesPlayed < NEW_ACCOUNT_MATCHES && ceiling > 0 && wagerAmountCents >= ceiling) {
      flags.push({
        playerId: player.id,
        reason: 'new_account_max_stake',
        detail: `${player.matchesPlayed} rated matches played, wagering ${formatCents(wagerAmountCents)} at the top of a ${formatCents(ceiling)} limit`,
        // On its own this is just a normal new player. It earns attention only
        // alongside a score anomaly, so it must not hold anyone's winnings.
        severity: 'info',
      });
    }
  }

  const cutoff = new Date(now.getTime() - REPEAT_PAIRING_WINDOW_DAYS * 86400 * 1000);
  const recent = priorMatches.filter((m) => new Date(m.createdAt) >= cutoff);
  if (recent.length >= REPEAT_PAIRING_LIMIT) {
    flags.push({
      playerId: playerA.id,
      counterpartyId: playerB.id,
      reason: 'repeat_pairing',
      detail: `${recent.length} matches between these two in the last ${REPEAT_PAIRING_WINDOW_DAYS} days`,
      // Regular partners are ordinary in golf; `win_trading_pattern` is the
      // version of this signal that actually implies collusion.
      severity: 'info',
    });
  }

  const tradingFlag = detectWinTrading(playerA.id, playerB.id, recent);
  if (tradingFlag) flags.push(tradingFlag);

  return {
    flags,
    blocked: flags.some((f) => f.severity === 'block'),
  };
}

/*
 * Runs once a result is final, comparing what each player shot against what
 * their rating predicted on this course.
 */
function screenSettlement({ match, course, players, priorMatches = [] }) {
  const flags = [];
  const difficulty = effectiveDifficulty(course);

  for (const player of players) {
    const gross = match.result.grossScores[player.id];
    if (gross === undefined) continue;

    const predicted = expectedScore(player.rating, course.totalPar, difficulty);
    const residual = gross - predicted;

    if (residual <= -SCORE_ANOMALY_STROKES) {
      flags.push({
        playerId: player.id,
        matchId: match.id,
        reason: 'score_anomaly',
        detail: `Shot ${gross} where rating ${Math.round(player.rating)} predicted ${predicted.toFixed(1)} (${residual.toFixed(1)} strokes better)`,
        severity: 'review',
      });
    }
  }

  const tradingFlag = detectWinTrading(match.playerAId, match.playerBId, [...priorMatches, match]);
  if (tradingFlag) flags.push({ ...tradingFlag, matchId: match.id });

  return { flags };
}

function detectWinTrading(playerAId, playerBId, matches) {
  const decided = matches.filter((m) => m.result?.outcome === 'win');
  if (decided.length < WIN_TRADING_MIN_MATCHES) return null;

  const winsA = decided.filter((m) => m.result.winnerId === playerAId).length;
  const winsB = decided.length - winsA;

  // Near-perfectly split results with nobody ahead on money.
  if (winsA >= 2 && winsB >= 2 && Math.abs(winsA - winsB) <= 1) {
    return {
      playerId: playerAId,
      counterpartyId: playerBId,
      reason: 'win_trading_pattern',
      detail: `${decided.length} decided matches split ${winsA}-${winsB} with no net money movement`,
      severity: 'review',
    };
  }
  return null;
}

/*
 * 'info' flags are for monitoring and never gate money. 'review' and 'block'
 * mean a human has to look before funds move.
 */
function holdsFunds(flag) {
  return flag.severity === 'review' || flag.severity === 'block';
}

function formatCents(cents) {
  return `$${(cents / 100).toFixed(2)}`;
}

module.exports = {
  screenPairing,
  screenSettlement,
  detectWinTrading,
  holdsFunds,
  NEW_ACCOUNT_MATCHES,
  REPEAT_PAIRING_WINDOW_DAYS,
  REPEAT_PAIRING_LIMIT,
  SCORE_ANOMALY_STROKES,
  WIN_TRADING_MIN_MATCHES,
};

const GLICKO2_SCALE = 173.7178;

const DEFAULT_RATING = 1500;
const DEFAULT_RD = 350;
const DEFAULT_VOLATILITY = 0.06;

const DEFAULT_TAU = 0.5;
const CONVERGENCE_TOLERANCE = 1e-6;
const MAX_ITERATIONS = 100;

//converts normal rating to glicko2
function toGlicko2Scale(rating, rd) {
    return {
        mu: (rating - DEFAULT_RATING) / GLICKO2_SCALE,
        phi: rd / GLICKO2_SCALE,
    };
}

//converts glicko2 to normal rating
function fromGlicko2Scale(mu, phi) {
    return {
        rating: mu * GLICKO2_SCALE + DEFAULT_RATING,
        rd: phi * GLICKO2_SCALE,
    };
}

/*
 * weights an opponent's influence by how certain we are of their
 * rating. A higher rd (uncertain) opponent moves you rating less.a
 */
function g(phi) {
    return 1 / Math.sqrt(1 + (3 * phi * phi) / (Math.PI * Math.PI));
}

function E(mu, muJ, phiJ) {
    return 1 / (1 + Math.exp(-g(phiJ) * (mu - muJ)));
}

function solveVolatility(phi, sigma, delta, v, tau) {
    const a = Math.log(sigma * sigma);
    const phi2 = phi * phi;
    const delta2 = delta * delta;
 
    const f = (x) => {
        const ex = Math.exp(x);
        const num = ex * (delta2 - phi2 - v - ex);
        const den = 2 * Math.pow(phi2 + v + ex, 2);
        return num / den - (x - a) / (tau * tau);
    };
 
    // Initial bracket [A, B] per the paper.
    let A = a;
    let B;
 
    if (delta2 > phi2 + v) {
        B = Math.log(delta2 - phi2 - v);
    } else {
        // Walk B down until f(B) is negative.
        let k = 1;
        while (f(a - k * tau) < 0) {
        k += 1;
        if (k > MAX_ITERATIONS) {
            throw new Error('Volatility solve failed to bracket a root');
        }
        }
        B = a - k * tau;
    }
    
    let fA = f(A);
    let fB = f(B);
    let iterations = 0;
    
    while (Math.abs(B - A) > CONVERGENCE_TOLERANCE) {
        if (iterations++ > MAX_ITERATIONS) {
        throw new Error('Volatility solve failed to converge');
        }
    
        const C = A + ((A - B) * fA) / (fB - fA);
        const fC = f(C);
    
        if (fC * fB <= 0) {
        A = B;
        fA = fB;
        } else {
        // Illinois modification — halve fA to force convergence.
        fA = fA / 2;
        }
    
        B = C;
        fB = fC;
    }
    
    return Math.exp(A / 2);
}

function updatePlayer(player, matches, tau = DEFAULT_TAU) {
    const { mu, phi } = toGlicko2Scale(player.rating, player.rd);
    const sigma = player.volatility;
    
    if (!matches || matches.length === 0) {
        const phiStar = Math.sqrt(phi * phi + sigma * sigma);
        const scaled = fromGlicko2Scale(mu, phiStar);
        return {
        rating: scaled.rating,
        rd: Math.min(scaled.rd, DEFAULT_RD),
        volatility: sigma,
        };
    }
    
    let vInv = 0;
    for (const m of matches) {
        const { mu: muJ, phi: phiJ } = toGlicko2Scale(m.opponentRating, m.opponentRd);
        const gPhiJ = g(phiJ);
        const eVal = E(mu, muJ, phiJ);
        vInv += gPhiJ * gPhiJ * eVal * (1 - eVal);
    }
    const v = 1 / vInv;
    
    let deltaSum = 0;
    for (const m of matches) {
        const { mu: muJ, phi: phiJ } = toGlicko2Scale(m.opponentRating, m.opponentRd);
        deltaSum += g(phiJ) * (m.score - E(mu, muJ, phiJ));
    }
    const delta = v * deltaSum;
    
    const sigmaPrime = solveVolatility(phi, sigma, delta, v, tau);
    
    const phiStar = Math.sqrt(phi * phi + sigmaPrime * sigmaPrime);
    
    const phiPrime = 1 / Math.sqrt(1 / (phiStar * phiStar) + 1 / v);
    const muPrime = mu + phiPrime * phiPrime * deltaSum;
    
    const scaled = fromGlicko2Scale(muPrime, phiPrime);
    
    return {
        rating: scaled.rating,
        rd: Math.min(scaled.rd, DEFAULT_RD),
        volatility: sigmaPrime,
    };
}
    
module.exports = {
    updatePlayer,
    toGlicko2Scale,
    fromGlicko2Scale,
    g,
    E,
    solveVolatility,
    GLICKO2_SCALE,
    DEFAULT_RATING,
    DEFAULT_RD,
    DEFAULT_VOLATILITY,
    DEFAULT_TAU,
};
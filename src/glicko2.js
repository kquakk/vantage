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


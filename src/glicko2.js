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


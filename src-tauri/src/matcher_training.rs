//! Fits the auto-matcher to the user's own verdicts.
//!
//! Training data comes from `match_feedback`: confirmed pairings are
//! positives, rejected/corrected pairings are negatives, and for every
//! confirmed pair the strongest same-driver runner-up candidates become
//! *implicit* negatives ("the user picked A, so B and C — which the scorer
//! also liked — were wrong"). A tiny logistic regression over the named
//! [`MatchFeatures`] is fit by full-batch gradient descent — deterministic,
//! dependency-free, and instant at this data size.
//!
//! The result only replaces the hand-tuned weights when it earns it:
//! grouped 5-fold cross-validation (folds split by listing so a listing
//! never straddles train/test) must score at least as well as the
//! hand-tuned baseline on the same folds, within a small tolerance. The
//! accepted model is stored as JSON under `settings::KEY_MATCH_MODEL` and
//! picked up by `ScoreModel::load` on the next scoring pass.
//!
//! `mine_aliases` is the second learner: title tokens that reliably
//! co-occur with a scheme word across confirmed matches — but never appear
//! in registry vocabulary themselves — become `scheme_aliases` rows with
//! `source = 'learned'`, bridging seller slang the seeds don't cover.

use std::collections::{HashMap, HashSet};

use chrono::Utc;
use serde::Serialize;
use sqlx::SqlitePool;

use crate::error::{AppError, AppResult};
use crate::settings;
use crate::sync::registry_auto_match::{
    build_signals, extract_features, load_aliases, load_candidate, load_candidates,
    load_listing_for_matching, scheme_tokens, sigmoid, tokenize, LearnedModel, MatchFeatures,
    MatchWeights, ScoreModel, FEATURE_NAMES, MIN_CONFIDENCE,
};

/// Minimum labeled data before a learned model may replace the defaults.
const MIN_POSITIVES: usize = 20;
const MIN_NEGATIVES: usize = 10;
/// The learned model may trail the baseline's CV accuracy by at most this
/// much and still activate (noise allowance at small sample sizes).
const CV_TOLERANCE: f64 = 0.02;
/// Hard negatives harvested per confirmed pair.
const IMPLICIT_NEGATIVES_PER_CONFIRM: usize = 3;
/// Implicit negatives carry less certainty than an explicit verdict.
const IMPLICIT_SAMPLE_WEIGHT: f64 = 0.5;
/// `maybe_retrain` fires once this many verdicts accumulate past the
/// last training run.
const AUTO_RETRAIN_NEW_ROWS: i64 = 25;

/// Learned-alias mining thresholds: a (title token → scheme token) bridge
/// needs at least this many supporting confirmed matches, and the scheme
/// token must appear in at least this fraction of the matches whose titles
/// carry the token.
const ALIAS_MIN_SUPPORT: u32 = 5;
const ALIAS_MIN_RATIO: f64 = 0.8;
/// Short tokens ("rfo", "din") are almost always fragments or codes, not
/// seller vocabulary worth bridging.
const ALIAS_MIN_TOKEN_LEN: usize = 4;

/// Listing-title words too generic to ever become aliases.
const ALIAS_STOPWORDS: &[&str] = &[
    "the",
    "and",
    "with",
    "for",
    "from",
    "new",
    "nib",
    "nibs",
    "mint",
    "rare",
    "htf",
    "vintage",
    "diecast",
    "die",
    "cast",
    "nascar",
    "racing",
    "race",
    "raced",
    "car",
    "cars",
    "truck",
    "scale",
    "limited",
    "edition",
    "autographed",
    "signed",
    "box",
    "boxed",
    "sealed",
    "free",
    "shipping",
    "lot",
    "read",
    "look",
    "nice",
    "great",
    "sample",
    "version",
];

#[derive(Debug, Serialize, Clone)]
pub struct TrainOutcome {
    /// True when a learned model was stored (data gate + CV gate passed).
    pub activated: bool,
    pub positives: u32,
    pub explicit_negatives: u32,
    pub implicit_negatives: u32,
    pub cv_accuracy: Option<f64>,
    pub cv_accuracy_baseline: Option<f64>,
    pub cv_rank_accuracy: Option<f64>,
    pub cv_rank_accuracy_baseline: Option<f64>,
    pub learned_aliases: u32,
    /// Human-readable outcome for the Settings page.
    pub message: String,
}

#[derive(Debug, Serialize, Clone)]
pub struct WeightRow {
    pub name: String,
    pub default_weight: f64,
    pub learned_weight: Option<f64>,
}

#[derive(Debug, Serialize, Clone)]
pub struct MatcherStatus {
    /// False → hand-tuned defaults are scoring.
    pub learned: bool,
    pub trained_at: Option<i64>,
    /// When the last training run happened (manual or automatic), even if
    /// it declined to activate a model.
    pub last_train_at: Option<i64>,
    pub positives: Option<u32>,
    pub explicit_negatives: Option<u32>,
    pub implicit_negatives: Option<u32>,
    pub cv_accuracy: Option<f64>,
    pub cv_accuracy_baseline: Option<f64>,
    pub cv_rank_accuracy: Option<f64>,
    pub cv_rank_accuracy_baseline: Option<f64>,
    /// Live COUNT(match_feedback) and how many arrived since training.
    pub feedback_rows: i64,
    pub new_since_train: Option<i64>,
    pub learned_aliases: i64,
    pub weights: Vec<WeightRow>,
}

struct Example {
    x: Vec<f64>,
    y: f64,
    /// Listing id — CV folds split on this so one listing's examples never
    /// straddle train/test.
    group: i64,
    implicit: bool,
}

/// Retrain from all accumulated feedback, then re-mine learned aliases.
pub async fn retrain(pool: &SqlitePool) -> AppResult<TrainOutcome> {
    // Record the attempt up front — even a declined or under-data run
    // counts, so `maybe_retrain` doesn't repeat it until enough new
    // verdicts arrive.
    let (feedback_rows,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM match_feedback")
        .fetch_one(pool)
        .await?;
    settings::set(
        pool,
        settings::KEY_MATCH_TRAIN_ATTEMPT,
        &feedback_rows.to_string(),
    )
    .await?;
    settings::set(
        pool,
        settings::KEY_MATCH_TRAIN_LAST_AT,
        &Utc::now().timestamp().to_string(),
    )
    .await?;

    let examples = assemble_examples(pool).await?;
    let positives = examples.iter().filter(|e| e.y > 0.5).count();
    let explicit_negatives = examples.iter().filter(|e| e.y < 0.5 && !e.implicit).count();
    let implicit_negatives = examples.iter().filter(|e| e.y < 0.5 && e.implicit).count();
    let learned_aliases = mine_aliases(pool).await?;

    let mut outcome = TrainOutcome {
        activated: false,
        positives: positives as u32,
        explicit_negatives: explicit_negatives as u32,
        implicit_negatives: implicit_negatives as u32,
        cv_accuracy: None,
        cv_accuracy_baseline: None,
        cv_rank_accuracy: None,
        cv_rank_accuracy_baseline: None,
        learned_aliases,
        message: String::new(),
    };

    if positives < MIN_POSITIVES || explicit_negatives + implicit_negatives < MIN_NEGATIVES {
        outcome.message = format!(
            "Not enough feedback yet ({positives} confirms, {} rejections — need at least \
             {MIN_POSITIVES} and {MIN_NEGATIVES}). Keep confirming and rejecting matches.",
            explicit_negatives + implicit_negatives
        );
        return Ok(outcome);
    }

    // The regression math is pure CPU — run it off the async workers so a
    // launch-time retrain can't starve UI commands.
    let (cv, w, b) = tokio::task::spawn_blocking(move || {
        let cv = cross_validate(&examples);
        let (w, b) = fit(&examples.iter().collect::<Vec<_>>());
        (cv, w, b)
    })
    .await
    .map_err(|e| AppError::Parse(format!("matcher training task failed: {e}")))?;
    outcome.cv_accuracy = Some(cv.point);
    outcome.cv_accuracy_baseline = Some(cv.point_baseline);
    outcome.cv_rank_accuracy = cv.rank;
    outcome.cv_rank_accuracy_baseline = cv.rank_baseline;

    let point_ok = cv.point + CV_TOLERANCE >= cv.point_baseline;
    let rank_ok = match (cv.rank, cv.rank_baseline) {
        (Some(r), Some(rb)) => r + CV_TOLERANCE >= rb,
        _ => true,
    };
    if !point_ok || !rank_ok {
        outcome.message = format!(
            "Learned weights didn't beat the built-ins in cross-validation \
             (verdict accuracy {:.0}% vs {:.0}%, ranking accuracy {} vs {}), \
             so the built-in weights stay active. More feedback usually fixes this.",
            cv.point * 100.0,
            cv.point_baseline * 100.0,
            fmt_pct(cv.rank),
            fmt_pct(cv.rank_baseline),
        );
        return Ok(outcome);
    }

    let model = LearnedModel {
        weights: MatchWeights::from_slice(&w),
        bias: b,
        trained_at: Utc::now().timestamp(),
        positives: positives as u32,
        explicit_negatives: explicit_negatives as u32,
        implicit_negatives: implicit_negatives as u32,
        cv_accuracy: cv.point,
        cv_accuracy_baseline: cv.point_baseline,
        cv_rank_accuracy: cv.rank,
        cv_rank_accuracy_baseline: cv.rank_baseline,
        feedback_rows_at_train: feedback_rows,
    };
    settings::set(
        pool,
        settings::KEY_MATCH_MODEL,
        &serde_json::to_string(&model).expect("model serializes"),
    )
    .await?;

    outcome.activated = true;
    outcome.message = format!(
        "Learned weights active: {:.0}% cross-validated verdict accuracy \
         (built-ins: {:.0}%), ranking accuracy {} (built-ins: {}), trained on \
         {} confirms and {} rejections.",
        cv.point * 100.0,
        cv.point_baseline * 100.0,
        fmt_pct(cv.rank),
        fmt_pct(cv.rank_baseline),
        positives,
        explicit_negatives + implicit_negatives
    );
    Ok(outcome)
}

fn fmt_pct(v: Option<f64>) -> String {
    match v {
        Some(v) => format!("{:.0}%", v * 100.0),
        None => "n/a".to_string(),
    }
}

/// Drop the learned model, returning scoring to the hand-tuned defaults.
/// Feedback and learned aliases are kept.
pub async fn reset(pool: &SqlitePool) -> AppResult<()> {
    settings::delete(pool, settings::KEY_MATCH_MODEL).await
}

/// Current state for the Settings page.
pub async fn status(pool: &SqlitePool) -> AppResult<MatcherStatus> {
    let (feedback_rows,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM match_feedback")
        .fetch_one(pool)
        .await?;
    let (learned_aliases,): (i64,) =
        sqlx::query_as("SELECT COUNT(*) FROM scheme_aliases WHERE source = 'learned'")
            .fetch_one(pool)
            .await?;
    let last_train_at: Option<i64> = settings::get(pool, settings::KEY_MATCH_TRAIN_LAST_AT)
        .await?
        .and_then(|s| s.parse().ok());

    let defaults = MatchWeights::default().to_vec();
    let model = match ScoreModel::load(pool).await {
        ScoreModel::Learned(m) => Some(m),
        ScoreModel::Handcrafted(_) => None,
    };
    let learned_vec = model.as_ref().map(|m| m.weights.to_vec());
    let weights = FEATURE_NAMES
        .iter()
        .enumerate()
        .map(|(i, name)| WeightRow {
            name: name.to_string(),
            default_weight: defaults[i],
            learned_weight: learned_vec.as_ref().map(|v| v[i]),
        })
        .collect();

    Ok(MatcherStatus {
        learned: model.is_some(),
        trained_at: model.as_ref().map(|m| m.trained_at),
        last_train_at,
        positives: model.as_ref().map(|m| m.positives),
        explicit_negatives: model.as_ref().map(|m| m.explicit_negatives),
        implicit_negatives: model.as_ref().map(|m| m.implicit_negatives),
        cv_accuracy: model.as_ref().map(|m| m.cv_accuracy),
        cv_accuracy_baseline: model.as_ref().map(|m| m.cv_accuracy_baseline),
        cv_rank_accuracy: model.as_ref().and_then(|m| m.cv_rank_accuracy),
        cv_rank_accuracy_baseline: model.as_ref().and_then(|m| m.cv_rank_accuracy_baseline),
        new_since_train: model
            .as_ref()
            .map(|m| feedback_rows - m.feedback_rows_at_train),
        feedback_rows,
        learned_aliases,
        weights,
    })
}

/// Payload of the "matcher-training" Tauri event emitted around an
/// *automatic* training run so the frontend can show a banner. Manual
/// retrains from the Settings page report their outcome inline instead.
#[derive(Debug, Serialize, Clone)]
pub struct TrainingEvent {
    /// "started" | "finished" | "failed"
    pub phase: String,
    pub message: String,
    /// Set on "finished": whether a learned model was activated.
    pub activated: Option<bool>,
}

fn emit_training_event(app: Option<&tauri::AppHandle>, event: TrainingEvent) {
    use tauri::Emitter;
    if let Some(app) = app {
        if let Err(e) = app.emit("matcher-training", event) {
            tracing::debug!("matcher-training emit failed (non-fatal): {e}");
        }
    }
}

/// Startup hook: retrain when enough new verdicts piled up since the last
/// run (or ever, if no model exists yet). Best-effort — failures only log.
/// When an `app` handle is given, "matcher-training" events bracket the
/// run so the UI can tell the user training is happening.
pub async fn maybe_retrain(pool: &SqlitePool, app: Option<&tauri::AppHandle>) {
    let count: Result<(i64,), _> = sqlx::query_as("SELECT COUNT(*) FROM match_feedback")
        .fetch_one(pool)
        .await;
    let Ok((count,)) = count else { return };
    let stored = match ScoreModel::load(pool).await {
        ScoreModel::Learned(m) => m.feedback_rows_at_train,
        ScoreModel::Handcrafted(_) => 0,
    };
    // A declined attempt counts too — otherwise a gate that keeps saying
    // "no" would make every launch pay for a full training pass.
    let attempted: i64 = settings::get(pool, settings::KEY_MATCH_TRAIN_ATTEMPT)
        .await
        .ok()
        .flatten()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    if count - stored.max(attempted) < AUTO_RETRAIN_NEW_ROWS {
        return;
    }
    emit_training_event(
        app,
        TrainingEvent {
            phase: "started".to_string(),
            message: format!("Training the auto-match model on {count} recorded match verdicts…"),
            activated: None,
        },
    );
    match retrain(pool).await {
        Ok(o) => {
            tracing::info!("matcher auto-retrain: {}", o.message);
            emit_training_event(
                app,
                TrainingEvent {
                    phase: "finished".to_string(),
                    message: o.message,
                    activated: Some(o.activated),
                },
            );
        }
        Err(e) => {
            tracing::warn!("matcher auto-retrain failed: {e}");
            emit_training_event(
                app,
                TrainingEvent {
                    phase: "failed".to_string(),
                    message: format!("Auto-match training failed: {e}"),
                    activated: None,
                },
            );
        }
    }
}

// ----- training-set assembly -----

/// Features are recomputed against today's data rather than read from the
/// verdict-time snapshot in `features_json`, so features added after a
/// verdict was recorded (and registry enrichment that happened since)
/// apply to the whole history — no re-confirming needed. The snapshot
/// stays in `match_feedback` purely as the historical record of what the
/// user saw. When the same pair was judged more than once, the latest
/// verdict wins. Pairs whose listing or entry has since been deleted are
/// skipped (cascades normally remove their feedback rows anyway).
async fn assemble_examples(pool: &SqlitePool) -> AppResult<Vec<Example>> {
    let rows: Vec<(i64, i64, String)> = sqlx::query_as(
        "SELECT listing_id, registry_entry_id, label
         FROM match_feedback
         WHERE registry_entry_id IS NOT NULL
         ORDER BY id",
    )
    .fetch_all(pool)
    .await?;

    // Latest verdict per (listing, entry) pair, then grouped by listing so
    // each listing's signals are built once.
    let mut latest: HashMap<(i64, i64), String> = HashMap::new();
    for (listing_id, entry_id, label) in rows {
        latest.insert((listing_id, entry_id), label);
    }
    let mut by_listing: HashMap<i64, Vec<(i64, String)>> = HashMap::new();
    for ((listing_id, entry_id), label) in &latest {
        by_listing
            .entry(*listing_id)
            .or_default()
            .push((*entry_id, label.clone()));
    }

    let aliases = load_aliases(pool).await?;
    let default_weights = MatchWeights::default();
    // Confirmed listings cluster on a handful of drivers, and popular
    // drivers have thousands of registry entries — cache the candidate
    // lists so each driver's entries are pulled from SQLite once, not once
    // per confirmed listing.
    let mut candidate_cache: HashMap<i64, Vec<crate::sync::registry_auto_match::Candidate>> =
        HashMap::new();
    let mut examples = Vec::new();
    for (listing_id, verdicts) in by_listing {
        let Some(listing) = load_listing_for_matching(pool, listing_id).await? else {
            continue;
        };
        let sig = build_signals(
            &listing.title,
            listing.raw_json.as_deref(),
            &aliases,
            &listing.attrs,
        );

        let mut any_confirmed = false;
        for (entry_id, label) in &verdicts {
            let Some(candidate) = load_candidate(pool, *entry_id).await? else {
                continue;
            };
            let driver_match =
                listing.driver_id.is_some() && listing.driver_id == candidate.driver_id;
            let (features, _) = extract_features(&sig, &candidate, driver_match);
            let confirmed = label == "confirmed";
            any_confirmed |= confirmed;
            examples.push(Example {
                x: features.to_vec(),
                y: if confirmed { 1.0 } else { 0.0 },
                group: listing_id,
                implicit: false,
            });
        }

        // Implicit negatives: the confirmed entry's strongest same-driver
        // rivals, minus anything already explicitly judged.
        let Some(driver_id) = listing.driver_id else {
            continue;
        };
        if !any_confirmed {
            continue;
        }
        let judged: HashSet<i64> = verdicts.iter().map(|(e, _)| *e).collect();
        if let std::collections::hash_map::Entry::Vacant(e) = candidate_cache.entry(driver_id) {
            e.insert(load_candidates(pool, driver_id).await?);
        }
        let mut rivals: Vec<(f64, MatchFeatures)> = candidate_cache[&driver_id]
            .iter()
            .filter(|c| !judged.contains(&c.id))
            .map(|c| {
                let (f, _) = extract_features(&sig, c, true);
                (f.score(&default_weights), f)
            })
            .collect();
        rivals.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
        for (_, f) in rivals.into_iter().take(IMPLICIT_NEGATIVES_PER_CONFIRM) {
            examples.push(Example {
                x: f.to_vec(),
                y: 0.0,
                group: listing_id,
                implicit: true,
            });
        }
    }

    Ok(examples)
}

// ----- logistic regression (pure, unit-tested) -----

/// Class-balanced sample weights so 3× more negatives than positives (or
/// vice versa) doesn't just teach the model the base rate; implicit
/// negatives are additionally discounted.
fn sample_weights(examples: &[&Example]) -> Vec<f64> {
    let n = examples.len() as f64;
    let n_pos = examples.iter().filter(|e| e.y > 0.5).count().max(1) as f64;
    let n_neg = (examples.len() - examples.iter().filter(|e| e.y > 0.5).count()).max(1) as f64;
    examples
        .iter()
        .map(|e| {
            let class = if e.y > 0.5 {
                n / (2.0 * n_pos)
            } else {
                n / (2.0 * n_neg)
            };
            if e.implicit {
                class * IMPLICIT_SAMPLE_WEIGHT
            } else {
                class
            }
        })
        .collect()
}

/// The hand-tuned weights are in "points" (50 ≈ the decision threshold);
/// dividing by this maps them into logit units comparable to what the
/// regression learns (observed data-rich weights land at roughly
/// default/4–default/6).
const PRIOR_SCALE: f64 = 5.0;
/// Pull strength toward the prior. Strong enough that a feature with no
/// evidence converges to its prior within the epoch budget, weak enough
/// that real gradient signal dominates wherever data exists.
const L2_TO_PRIOR: f64 = 0.005;

/// Full-batch gradient descent, deterministic, with two pieces of domain
/// knowledge baked in:
///
/// - **Priors instead of zero**: weights start at (and are regularized
///   toward) the hand-tuned defaults scaled into logit units. A feature
///   the data says nothing about keeps its sensible built-in value — an
///   OEM conflict stays a real penalty even before the user has ever
///   judged a cross-OEM pair — instead of decaying to "irrelevant".
/// - **Sign constraints**: match features can never learn a negative
///   weight, conflict features never a positive one. Sampling artifacts
///   (e.g. attribute agreement showing up mostly on rejected pairs) can
///   push a weight to zero but not through it into a perverse direction.
///
/// L2 is applied to weights (toward the prior), not bias. Returns
/// (weights, bias).
fn fit(examples: &[&Example]) -> (Vec<f64>, f64) {
    let dims = FEATURE_NAMES.len();
    let sw = sample_weights(examples);
    let priors: Vec<f64> = MatchWeights::default()
        .to_vec()
        .iter()
        .map(|d| d / PRIOR_SCALE)
        .collect();
    let mut w = priors.clone();
    let mut b = 0.0;
    let lr = 0.5;
    let n = examples.len() as f64;
    for _ in 0..2000 {
        let mut gw = vec![0.0; dims];
        let mut gb = 0.0;
        for (e, &s) in examples.iter().zip(&sw) {
            let z: f64 = e.x.iter().zip(&w).map(|(x, w)| x * w).sum::<f64>() + b;
            let err = (sigmoid(z) - e.y) * s;
            for (g, x) in gw.iter_mut().zip(&e.x) {
                *g += err * x;
            }
            gb += err;
        }
        for i in 0..dims {
            w[i] -= lr * (gw[i] / n + L2_TO_PRIOR * (w[i] - priors[i]));
            // Sign constraint: never cross zero against the feature's
            // known direction (the prior's sign).
            if priors[i] >= 0.0 {
                w[i] = w[i].max(0.0);
            } else {
                w[i] = w[i].min(0.0);
            }
        }
        b -= lr * gb / n;
    }
    (w, b)
}

struct CvMetrics {
    /// Accuracy on held-out *explicit* verdicts (what the user judged).
    /// Implicit negatives train the folds but are excluded here — they are
    /// selected to be the hardest cases, so scoring on them stacks the
    /// test set and makes both models look meaninglessly bad.
    point: f64,
    point_baseline: f64,
    /// Fraction of held-out confirmed listings whose confirmed entry
    /// outranks all of its implicit rivals — the decision `pick_best`
    /// actually makes. None when no held-out listing has rivals.
    rank: Option<f64>,
    rank_baseline: Option<f64>,
}

/// Grouped 5-fold CV (folds split by listing). The baseline is the
/// hand-tuned weights with the shipping decision rule (score ≥
/// `MIN_CONFIDENCE` → match); the learned rule is sigmoid ≥ 0.5, i.e.
/// z ≥ 0.
fn cross_validate(examples: &[Example]) -> CvMetrics {
    let defaults = MatchWeights::default().to_vec();
    let dot = |x: &[f64], w: &[f64]| -> f64 { x.iter().zip(w).map(|(a, b)| a * b).sum() };
    let (mut point_c, mut point_cb, mut point_n) = (0usize, 0usize, 0usize);
    let (mut rank_c, mut rank_cb, mut rank_n) = (0usize, 0usize, 0usize);

    for fold in 0..5i64 {
        let (train, test): (Vec<&Example>, Vec<&Example>) =
            examples.iter().partition(|e| e.group.rem_euclid(5) != fold);
        if test.is_empty() || train.is_empty() {
            continue;
        }
        let (w, b) = fit(&train);

        for e in test.iter().filter(|e| !e.implicit) {
            if (dot(&e.x, &w) + b >= 0.0) == (e.y > 0.5) {
                point_c += 1;
            }
            if (dot(&e.x, &defaults) >= MIN_CONFIDENCE) == (e.y > 0.5) {
                point_cb += 1;
            }
            point_n += 1;
        }

        // Ranking: group the held-out examples by listing; a listing with a
        // confirmed positive and at least one implicit rival scores when
        // the positive beats every rival.
        let mut groups: HashMap<i64, (Vec<&Example>, Vec<&Example>)> = HashMap::new();
        for e in &test {
            let entry = groups.entry(e.group).or_default();
            if e.y > 0.5 {
                entry.0.push(e);
            } else if e.implicit {
                entry.1.push(e);
            }
        }
        for (_, (positives, rivals)) in groups {
            if rivals.is_empty() {
                continue;
            }
            for p in positives {
                let learned_top = rivals.iter().all(|r| dot(&p.x, &w) > dot(&r.x, &w));
                let baseline_top = rivals
                    .iter()
                    .all(|r| dot(&p.x, &defaults) > dot(&r.x, &defaults));
                if learned_top {
                    rank_c += 1;
                }
                if baseline_top {
                    rank_cb += 1;
                }
                rank_n += 1;
            }
        }
    }

    CvMetrics {
        point: if point_n == 0 {
            0.0
        } else {
            point_c as f64 / point_n as f64
        },
        point_baseline: if point_n == 0 {
            0.0
        } else {
            point_cb as f64 / point_n as f64
        },
        rank: (rank_n > 0).then_some(rank_c as f64 / rank_n as f64),
        rank_baseline: (rank_n > 0).then_some(rank_cb as f64 / rank_n as f64),
    }
}

// ----- learned scheme aliases -----

/// Mine (title token → scheme token) bridges from confirmed matches and
/// replace the `source = 'learned'` alias rows with the current crop.
/// Conservative by construction: a token must be pure seller vocabulary
/// (absent from every scheme/OEM/brand/driver name in the registry), must
/// co-occur with the scheme token in at least `ALIAS_MIN_SUPPORT` distinct
/// confirmed matches, and in at least `ALIAS_MIN_RATIO` of all confirmed
/// matches whose titles carry it.
pub async fn mine_aliases(pool: &SqlitePool) -> AppResult<u32> {
    let pairs: Vec<(String, String)> = sqlx::query_as(
        "SELECT l.title, re.scheme_text
         FROM listing_matches lm
         JOIN listings l ON l.id = lm.listing_id
         JOIN registry_entries re ON re.id = lm.registry_entry_id
         WHERE lm.user_confirmed = 1 AND lm.registry_entry_id IS NOT NULL
           AND re.scheme_text IS NOT NULL",
    )
    .fetch_all(pool)
    .await?;

    let registry_vocab = registry_vocabulary(pool).await?;
    let stop: HashSet<&str> = ALIAS_STOPWORDS.iter().copied().collect();

    let mut co: HashMap<(String, String), u32> = HashMap::new();
    let mut t_count: HashMap<String, u32> = HashMap::new();
    for (title, scheme) in &pairs {
        let title_tokens: HashSet<String> = tokenize(title)
            .into_iter()
            .filter(|t| {
                t.len() >= ALIAS_MIN_TOKEN_LEN
                    && !t.chars().all(|c| c.is_ascii_digit())
                    && !registry_vocab.contains(t)
                    && !stop.contains(t.as_str())
            })
            .collect();
        let s_tokens: HashSet<String> = scheme_tokens(scheme)
            .into_iter()
            .filter(|s| s.len() >= 3)
            .collect();
        for t in &title_tokens {
            *t_count.entry(t.clone()).or_default() += 1;
            for s in &s_tokens {
                *co.entry((t.clone(), s.clone())).or_default() += 1;
            }
        }
    }

    sqlx::query("DELETE FROM scheme_aliases WHERE source = 'learned'")
        .execute(pool)
        .await?;

    let now = Utc::now().timestamp();
    let mut inserted = 0u32;
    for ((t, s), support) in co {
        if support < ALIAS_MIN_SUPPORT || t == s {
            continue;
        }
        let ratio = support as f64 / t_count[&t] as f64;
        if ratio < ALIAS_MIN_RATIO {
            continue;
        }
        let res = sqlx::query(
            "INSERT OR IGNORE INTO scheme_aliases (alias, canonical, source, created_at)
             VALUES (?, ?, 'learned', ?)",
        )
        .bind(&t)
        .bind(&s)
        .bind(now)
        .execute(pool)
        .await?;
        inserted += res.rows_affected() as u32;
    }
    if inserted > 0 {
        tracing::info!("alias mining: learned {inserted} scheme aliases");
    }
    Ok(inserted)
}

/// Every token the registry itself uses — scheme texts, OEMs, brands, and
/// driver names. A title token that exists here is registry vocabulary and
/// doesn't need an alias bridge.
async fn registry_vocabulary(pool: &SqlitePool) -> AppResult<HashSet<String>> {
    let mut vocab = HashSet::new();
    let entry_rows: Vec<(Option<String>, Option<String>, Option<String>)> =
        sqlx::query_as("SELECT scheme_text, oem, brand FROM registry_entries")
            .fetch_all(pool)
            .await?;
    for (scheme, oem, brand) in entry_rows {
        for text in [scheme, oem, brand].into_iter().flatten() {
            vocab.extend(tokenize(&text));
        }
    }
    let driver_rows: Vec<(String,)> = sqlx::query_as("SELECT name FROM drivers")
        .fetch_all(pool)
        .await?;
    for (name,) in driver_rows {
        vocab.extend(tokenize(&name));
    }
    Ok(vocab)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ex(x: Vec<f64>, y: f64, group: i64) -> Example {
        Example {
            x,
            y,
            group,
            implicit: false,
        }
    }

    /// Pad a short feature prefix out to the full width.
    fn padded(prefix: &[f64]) -> Vec<f64> {
        let mut v = prefix.to_vec();
        v.resize(FEATURE_NAMES.len(), 0.0);
        v
    }

    #[test]
    fn fit_separates_a_predictive_feature() {
        // Feature 1 present → positive, feature 2 present → negative.
        let mut examples = Vec::new();
        for i in 0..30 {
            examples.push(ex(padded(&[1.0, 1.0]), 1.0, i));
            examples.push(ex(padded(&[1.0, 0.0, 1.0]), 0.0, i + 100));
        }
        let (w, b) = fit(&examples.iter().collect::<Vec<_>>());
        let pos = sigmoid(
            padded(&[1.0, 1.0])
                .iter()
                .zip(&w)
                .map(|(x, w)| x * w)
                .sum::<f64>()
                + b,
        );
        let neg = sigmoid(
            padded(&[1.0, 0.0, 1.0])
                .iter()
                .zip(&w)
                .map(|(x, w)| x * w)
                .sum::<f64>()
                + b,
        );
        assert!(pos > 0.9, "positive pattern scored {pos}");
        assert!(neg < 0.1, "negative pattern scored {neg}");
        assert!(w[1] > 0.0 && w[2] < 0.0);
    }

    #[test]
    fn match_features_cannot_learn_negative_weights() {
        // Rig a match-type feature (index 1 = prod_count_match, prior +6)
        // to appear only on negatives — the sampling artifact that
        // produced a perverse negative OEM-match weight on real data. The
        // constraint must clamp it at zero, not let it go negative.
        let mut examples = Vec::new();
        for i in 0..30 {
            examples.push(ex(padded(&[1.0]), 1.0, i));
            examples.push(ex(padded(&[1.0, 1.0]), 0.0, i + 100));
        }
        let (w, _) = fit(&examples.iter().collect::<Vec<_>>());
        assert!(w[1] >= 0.0, "match weight went perverse: {}", w[1]);
        assert!(w[1] < 0.5, "should be clamped near zero, got {}", w[1]);
    }

    #[test]
    fn unobserved_features_keep_their_prior() {
        // No example ever exercises attr_oem_conflict; its weight must
        // stay at the scaled default instead of decaying toward zero.
        let mut examples = Vec::new();
        for i in 0..30 {
            examples.push(ex(padded(&[1.0, 1.0]), 1.0, i));
            examples.push(ex(padded(&[1.0, 0.0, 1.0]), 0.0, i + 100));
        }
        let (w, _) = fit(&examples.iter().collect::<Vec<_>>());
        let idx = FEATURE_NAMES
            .iter()
            .position(|n| *n == "attr_oem_conflict")
            .unwrap();
        let prior = MatchWeights::default().to_vec()[idx] / PRIOR_SCALE;
        assert!(
            (w[idx] - prior).abs() < 0.05,
            "expected ~{prior}, got {}",
            w[idx]
        );
    }

    #[test]
    fn cross_validate_scores_a_learnable_set_high() {
        let mut examples = Vec::new();
        for i in 0..50 {
            examples.push(ex(padded(&[1.0, 1.0]), 1.0, i));
            examples.push(ex(padded(&[1.0, 0.0, 1.0]), 0.0, i + 1000));
        }
        let cv = cross_validate(&examples);
        assert!(cv.point > 0.9, "cv accuracy was {}", cv.point);
    }

    #[test]
    fn sample_weights_balance_classes() {
        let mut examples = Vec::new();
        for i in 0..10 {
            examples.push(ex(padded(&[1.0]), 1.0, i));
        }
        for i in 0..30 {
            examples.push(ex(padded(&[1.0]), 0.0, i + 100));
        }
        let sw = sample_weights(&examples.iter().collect::<Vec<_>>());
        let pos_total: f64 = sw[..10].iter().sum();
        let neg_total: f64 = sw[10..].iter().sum();
        assert!((pos_total - neg_total).abs() < 1e-9);
    }

    // --- DB-backed tests -------------------------------------------------

    use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
    use std::str::FromStr;

    async fn migrated_pool() -> SqlitePool {
        let opts = SqliteConnectOptions::from_str("sqlite::memory:")
            .unwrap()
            .foreign_keys(true);
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(opts)
            .await
            .expect("open in-memory db");
        sqlx::migrate!("./migrations")
            .run(&pool)
            .await
            .expect("run migrations");
        pool
    }

    async fn insert_driver(pool: &SqlitePool, name: &str, norm: &str) -> i64 {
        sqlx::query("INSERT INTO drivers (name, normalized_name) VALUES (?, ?)")
            .bind(name)
            .bind(norm)
            .execute(pool)
            .await
            .unwrap()
            .last_insert_rowid()
    }

    async fn insert_listing(pool: &SqlitePool, title: &str, driver_id: Option<i64>) -> i64 {
        let (n,): (i64,) = sqlx::query_as("SELECT COUNT(*) FROM listings")
            .fetch_one(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO listings
                (seller_id, external_id, url, title, driver_id, saved_at, last_seen_at)
             VALUES (1, ?, 'https://example.com', ?, ?, 0, 0)",
        )
        .bind(format!("v1|{n}|0"))
        .bind(title)
        .bind(driver_id)
        .execute(pool)
        .await
        .unwrap()
        .last_insert_rowid()
    }

    async fn insert_entry(
        pool: &SqlitePool,
        guid: &str,
        driver_id: Option<i64>,
        year: Option<i64>,
        scale: Option<&str>,
        scheme: &str,
    ) -> i64 {
        sqlx::query(
            "INSERT INTO registry_entries
                (external_id, driver_id, year, scale, scheme_text, fetched_at)
             VALUES (?, ?, ?, ?, ?, 0)",
        )
        .bind(guid)
        .bind(driver_id)
        .bind(year)
        .bind(scale)
        .bind(scheme)
        .execute(pool)
        .await
        .unwrap()
        .last_insert_rowid()
    }

    /// The trainer recomputes features from the listing/entry rows, so the
    /// snapshot is deliberately NULL here.
    async fn insert_feedback(pool: &SqlitePool, listing_id: i64, entry_id: i64, label: &str) {
        sqlx::query(
            "INSERT INTO match_feedback
                (listing_id, registry_entry_id, label, source, features_json, score, created_at)
             VALUES (?, ?, ?, 'test', NULL, NULL, 0)",
        )
        .bind(listing_id)
        .bind(entry_id)
        .bind(label)
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn retrain_below_data_gate_stays_on_defaults() {
        let pool = migrated_pool().await;
        let outcome = retrain(&pool).await.unwrap();
        assert!(!outcome.activated);
        assert!(outcome.message.contains("Not enough feedback"));
        assert!(matches!(
            ScoreModel::load(&pool).await,
            ScoreModel::Handcrafted(_)
        ));
        // Even a declined run records the attempt, so the startup
        // auto-retrain won't repeat it until new verdicts arrive.
        let attempted = settings::get(&pool, settings::KEY_MATCH_TRAIN_ATTEMPT)
            .await
            .unwrap();
        assert_eq!(attempted.as_deref(), Some("0"));
    }

    #[tokio::test]
    async fn retrain_learns_and_activates_from_verdicts() {
        let pool = migrated_pool().await;
        let driver = insert_driver(&pool, "Jeff Gordon", "jeff gordon").await;
        let entry = insert_entry(
            &pool,
            "guid-train",
            Some(driver),
            Some(2007),
            Some("1:24"),
            "#24 Nicorette",
        )
        .await;

        // Features are recomputed from these rows at training time:
        // positives match the entry's year/scale/scheme, negatives conflict.
        for i in 0..30 {
            let l = insert_listing(
                &pool,
                &format!("2007 Jeff Gordon Nicorette 1:24 diecast {i}"),
                Some(driver),
            )
            .await;
            insert_feedback(&pool, l, entry, "confirmed").await;
        }
        for i in 0..15 {
            let l = insert_listing(
                &pool,
                &format!("1999 Jeff Gordon Bud 1:64 diecast {i}"),
                Some(driver),
            )
            .await;
            insert_feedback(&pool, l, entry, "rejected").await;
        }

        let outcome = retrain(&pool).await.unwrap();
        assert!(outcome.activated, "message: {}", outcome.message);
        assert_eq!(outcome.positives, 30);
        assert_eq!(outcome.explicit_negatives, 15);
        assert!(outcome.cv_accuracy.unwrap() > 0.9);

        // The stored model scores the two recomputed patterns on opposite
        // sides of the 50 threshold.
        let pos = MatchFeatures {
            driver_match: 1.0,
            year_match: 1.0,
            scale_match: 1.0,
            scheme_overlap: 1.0,
            ..Default::default()
        };
        let neg = MatchFeatures {
            driver_match: 1.0,
            year_conflict: 1.0,
            scale_conflict: 1.0,
            ..Default::default()
        };
        let model = ScoreModel::load(&pool).await;
        assert!(matches!(model, ScoreModel::Learned(_)));
        assert!(model.confidence(&pos) > MIN_CONFIDENCE);
        assert!(model.confidence(&neg) < MIN_CONFIDENCE);

        // Reset drops back to the defaults.
        reset(&pool).await.unwrap();
        assert!(matches!(
            ScoreModel::load(&pool).await,
            ScoreModel::Handcrafted(_)
        ));
    }

    #[tokio::test]
    async fn mines_seller_vocabulary_aliases() {
        let pool = migrated_pool().await;
        // "budcar" is seller slang: in titles, never in registry vocabulary.
        // "diecast" is stopworded even though it also co-occurs.
        for i in 0..5 {
            let entry = insert_entry(
                &pool,
                &format!("guid-{i}"),
                None,
                None,
                None,
                "Budweiser Racing",
            )
            .await;
            let l = insert_listing(&pool, &format!("Dale budcar diecast red {i}"), None).await;
            sqlx::query(
                "INSERT INTO listing_matches
                    (listing_id, registry_entry_id, confidence, user_confirmed, matched_at)
                 VALUES (?, ?, 100.0, 1, 0)",
            )
            .bind(l)
            .bind(entry)
            .execute(&pool)
            .await
            .unwrap();
        }

        let inserted = mine_aliases(&pool).await.unwrap();
        assert!(inserted > 0);
        let (budcar,): (i64,) = sqlx::query_as(
            "SELECT COUNT(*) FROM scheme_aliases
             WHERE alias = 'budcar' AND canonical = 'budweiser' AND source = 'learned'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(budcar, 1);
        let (stopworded,): (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM scheme_aliases WHERE alias = 'diecast'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(stopworded, 0);
        // Re-mining replaces rather than duplicates.
        mine_aliases(&pool).await.unwrap();
        let (budcar2,): (i64,) =
            sqlx::query_as("SELECT COUNT(*) FROM scheme_aliases WHERE alias = 'budcar' AND canonical = 'budweiser'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(budcar2, 1);
    }
}

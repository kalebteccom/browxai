//! The person's idle time with the helper's own input left out (RFC 0016 G8).
//!
//! The display server restarts its idle time on any input, the helper's own
//! included. The ledger keeps when the helper sent input. When the newest event
//! falls in one of those spans it is the helper's, and the person's idle time is
//! counted from the last event outside them. Any other event is the person's.
//!
//! No clock of its own: the caller passes times in milliseconds on one
//! monotonic clock.

use std::collections::VecDeque;

/// Slack around a span, for a server clock that ticks in steps of a few ms.
const TOLERANCE_MS: f64 = 10.0;
/// A reading that took longer does not say when the newest event was, so it is
/// read as the person's.
const MAX_READ_MS: f64 = 100.0;
/// How many spans are kept. An event only an older one explains reads as the person's.
const MAX_SPANS: usize = 64;

#[derive(Debug, Default)]
pub struct HumanIdleLedger {
    own: VecDeque<(f64, f64)>,
    person_ms: Option<f64>,
}

impl HumanIdleLedger {
    /// The helper sent input that the server saw between `from_ms` and `to_ms`.
    pub fn record_own(&mut self, from_ms: f64, to_ms: f64) {
        if self.own.len() == MAX_SPANS {
            self.own.pop_front();
        }
        self.own.push_back((from_ms, to_ms));
    }

    /// The person's idle time, from the server's `idle_ms`, which was asked for at
    /// `asked_ms` and answered by `answered_ms`. Without an earlier event of the
    /// person to count from, the server's own value.
    pub fn person_idle_ms(&mut self, asked_ms: f64, answered_ms: f64, idle_ms: u64) -> u64 {
        let idle = idle_ms as f64;
        let (first, last) = (asked_ms - idle, answered_ms - idle);
        let own = answered_ms - asked_ms <= MAX_READ_MS
            && self
                .own
                .iter()
                .any(|&(from, to)| last >= from - TOLERANCE_MS && first <= to + TOLERANCE_MS);
        if !own {
            self.person_ms = Some(self.person_ms.map_or(last, |seen| seen.max(last)));
            return idle_ms;
        }
        match self.person_ms {
            Some(person) => idle_ms.max((answered_ms - person).max(0.0) as u64),
            None => idle_ms,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn own_input_keeps_the_persons_idle_time_running() {
        let mut ledger = HumanIdleLedger::default();
        assert_eq!(ledger.person_idle_ms(10_000.0, 10_001.0, 5_000), 5_000);
        ledger.record_own(10_005.0, 10_010.0);
        // The newest event is at 10_008, inside the span.
        assert_eq!(ledger.person_idle_ms(10_020.0, 10_021.0, 12), 5_020);
        assert_eq!(ledger.person_idle_ms(12_008.0, 12_009.0, 2_000), 7_008);
    }

    #[test]
    fn input_between_two_of_the_helpers_is_the_persons() {
        let mut ledger = HumanIdleLedger::default();
        ledger.person_idle_ms(10_000.0, 10_000.0, 5_000);
        ledger.record_own(10_005.0, 10_010.0);
        assert_eq!(ledger.person_idle_ms(10_060.0, 10_060.0, 10), 10);
        // It still counts once the helper's next input is the newest.
        ledger.record_own(10_100.0, 10_105.0);
        assert_eq!(ledger.person_idle_ms(10_200.0, 10_200.0, 97), 150);
    }

    #[test]
    fn an_unknown_person_or_a_slow_reading_keeps_the_servers_value() {
        let mut ledger = HumanIdleLedger::default();
        ledger.record_own(1_000.0, 1_005.0);
        assert_eq!(ledger.person_idle_ms(1_010.0, 1_010.0, 6), 6);

        ledger.person_idle_ms(1_010.0, 1_010.0, 900);
        assert_eq!(ledger.person_idle_ms(1_010.0, 1_500.0, 6), 6);
    }

    #[test]
    fn only_the_newest_spans_are_kept() {
        let mut ledger = HumanIdleLedger::default();
        for i in 0..=MAX_SPANS {
            let at = i as f64 * 1_000.0;
            ledger.record_own(at, at);
        }
        assert_eq!(ledger.own.len(), MAX_SPANS);
        assert_eq!(ledger.own[0], (1_000.0, 1_000.0));
    }
}

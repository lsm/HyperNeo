use std::collections::VecDeque;
use std::sync::Arc;
use tokio::time::{Duration, Instant};

/// A worker that makes no call for this long loses its place, so one that stopped calling
/// cannot keep the desktop.
pub(super) const IDLE: Duration = Duration::from_secs(180);

struct Seat {
    worker: String,
    todo: String,
    seen: Instant,
    calls: Arc<()>,
    ended: bool,
}

/// The first slots in arrival order are admitted. Retries update a seat in place.
pub(super) struct Desk {
    slots: usize,
    line: VecDeque<Seat>,
}

impl Default for Desk {
    fn default() -> Self {
        Self::new(
            std::env::var("HYPERNEO_DESKTOP_MAX_WORKERS")
                .ok()
                .as_deref(),
        )
    }
}

pub(super) struct Wait {
    pub first: bool,
    pub occupied: usize,
}

impl Desk {
    fn new(limit: Option<&str>) -> Self {
        let slots = limit
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|n| (1..=4).contains(n))
            .unwrap_or(4);
        Self {
            slots,
            line: VecDeque::new(),
        }
    }

    pub(super) fn pin(&self, worker: &str) -> Option<Arc<()>> {
        self.line
            .iter()
            .take(self.slots)
            .find(|s| s.worker == worker)
            .map(|s| s.calls.clone())
    }

    pub(super) fn holds(&self, worker: &str, todo: &str, now: Instant) -> bool {
        self.line.iter().take(self.slots).any(|seat| {
            !seat.ended && seat.worker == worker && seat.todo == todo && seat.seen + IDLE > now
        })
    }

    /// Removes the workers whose todos have ended or who went idle, and returns them.
    pub(super) fn end(
        &mut self,
        live_todos: Option<&[String]>,
        now: Instant,
        held: impl Fn(&str) -> bool,
    ) -> Vec<String> {
        for seat in &mut self.line {
            seat.ended |= live_todos.is_some_and(|todos| !todos.contains(&seat.todo))
                || seat.seen + IDLE <= now;
        }
        let (live, ended): (VecDeque<Seat>, VecDeque<Seat>) = std::mem::take(&mut self.line)
            .into_iter()
            .partition(|seat| {
                !seat.ended || Arc::strong_count(&seat.calls) > 1 || held(&seat.worker)
            });
        self.line = live;
        ended.into_iter().map(|seat| seat.worker).collect()
    }

    /// Waiting keeps the original place, including after an immediate queue reply.
    pub(super) fn take(&mut self, worker: &str, todo: &str, now: Instant) -> Result<Arc<()>, Wait> {
        let first = match self.line.iter_mut().find(|seat| seat.worker == worker) {
            Some(seat) => {
                seat.todo = todo.to_owned();
                seat.seen = now;
                false
            }
            None => {
                self.line.push_back(Seat {
                    worker: worker.to_owned(),
                    todo: todo.to_owned(),
                    seen: now,
                    calls: Arc::new(()),
                    ended: false,
                });
                true
            }
        };
        self.pin(worker).ok_or(Wait {
            first,
            occupied: self.slots,
        })
    }

    pub(super) fn cancel_wait(&mut self, worker: &str) {
        self.line
            .retain(|seat| seat.worker != worker || Arc::strong_count(&seat.calls) > 1);
    }

    pub(super) fn leave(&mut self, worker: &str) {
        self.line.retain(|seat| seat.worker != worker);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn limit_is_bounded_and_distinct_workers_keep_their_places() {
        for value in [
            None,
            Some(""),
            Some("0"),
            Some("-1"),
            Some("5"),
            Some("2.5"),
        ] {
            assert_eq!(Desk::new(value).slots, 4);
        }
        for slots in 1..=4 {
            let mut desk = Desk::new(Some(&slots.to_string()));
            let now = Instant::now();
            for worker in ["a", "b", "c", "d"].iter().take(slots) {
                for _ in 0..2 {
                    assert!(desk.take(worker, worker, now).is_ok());
                }
            }
            let wait = desk.take("e", "e", now).unwrap_err();
            assert!(wait.first);
            assert_eq!(wait.occupied, slots);
            assert!(desk.take("f", "f", now).is_err());
            desk.leave("a");
            assert!(!desk.take("f", "f", now).unwrap_err().first);
            assert!(desk.take("e", "e", now).is_ok());
        }
    }

    #[test]
    fn ending_a_todo_invalidates_input_but_keeps_the_slot_until_settled() {
        let mut desk = Desk::new(Some("1"));
        let now = Instant::now();
        let call = desk.take("a", "a", now).ok().unwrap();
        let live = ["b".to_string()];
        assert!(desk.end(Some(&live), now, |_| false).is_empty());
        assert!(!desk.holds("a", "a", now));
        assert!(desk.take("b", "b", now).is_err());
        drop(call);
        assert_eq!(desk.end(Some(&live), now, |_| false), ["a"]);
        assert!(desk.take("b", "b", now).is_ok());
    }

    #[test]
    fn workers_take_turns_in_arrival_order() {
        let mut desk = Desk::new(Some("1"));
        let now = Instant::now();
        let all: Vec<String> = ["t1", "t2", "t3"].map(String::from).into();
        assert!(desk.take("a", "t1", now).is_ok());
        assert!(desk.take("b", "t2", now).is_err());
        assert!(desk.take("c", "t3", now).is_err());
        assert!(desk.end(Some(&all), now, |_| false).is_empty());
        assert!(desk.take("a", "t1", now).is_ok());
        assert_eq!(desk.end(Some(&all[1..]), now, |_| false), ["a"]);
        assert!(desk.take("c", "t3", now).is_err());
        assert!(desk.take("b", "t2", now).is_ok());
        desk.leave("b");
        assert!(desk.take("c", "t3", now).is_ok());
    }

    #[test]
    fn a_holder_that_stops_calling_loses_the_desktop() {
        let mut desk = Desk::new(Some("1"));
        let now = Instant::now();
        let all: Vec<String> = ["t1", "t2"].map(String::from).into();
        assert!(desk.take("a", "t1", now).is_ok());
        assert!(desk.take("b", "t2", now + IDLE / 2).is_err());
        assert!(desk.end(Some(&all), now + IDLE / 2, |_| false).is_empty());
        assert_eq!(desk.end(Some(&all), now + IDLE, |_| false), ["a"]);
        assert!(desk.take("b", "t2", now + IDLE).is_ok());
    }
}

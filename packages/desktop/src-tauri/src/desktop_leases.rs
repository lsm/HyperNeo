use serde_json::Value;

#[derive(Clone, Debug, PartialEq)]
pub(super) struct Target {
    pub(super) instance: Value,
    pub(super) window: u32,
}

impl Target {
    pub(super) fn of(observed: &Value) -> Option<Self> {
        let instance = observed.get("instance").filter(|value| !value.is_null())?;
        Some(Self {
            instance: instance.clone(),
            window: u32::try_from(observed["window_id"].as_u64()?)
                .ok()
                .filter(|id| *id > 0)?,
        })
    }
}

struct Lease {
    worker: String,
    todo: String,
    target: Target,
    /// Input may still be running: kept until `settle` or a confirmed `release`.
    busy: bool,
}

#[derive(Default)]
pub(super) struct Leases {
    held: Vec<Lease>,
    closing: Option<Target>,
}

impl Leases {
    pub(super) fn reserve(&mut self, target: &Target) -> bool {
        if self.closing.is_some() || self.held.iter().any(|lease| &lease.target == target) {
            return false;
        }
        self.closing = Some(target.clone());
        true
    }

    pub(super) fn finish_close(&mut self) {
        self.closing = None;
    }

    /// Called while the worker's own driver slot is held, so none of its earlier input is in flight.
    pub(super) fn acquire(
        &mut self,
        worker: &str,
        todo: &str,
        live_todos: &[String],
        target: &Target,
        live: impl Fn(&Target) -> bool,
    ) -> Result<(), String> {
        if self.closing.as_ref() == Some(target) {
            return Err("cleanup".into());
        }
        self.held.retain(|lease| {
            lease.busy
                || (live(&lease.target)
                    && live_todos.contains(&lease.todo)
                    && !(lease.worker == worker && lease.todo != todo))
        });
        if let Some(lease) = self
            .held
            .iter()
            .find(|lease| (lease.worker != worker || lease.todo != todo) && &lease.target == target)
        {
            return Err(lease.worker.clone());
        }
        match self
            .held
            .iter_mut()
            .find(|lease| lease.worker == worker && &lease.target == target)
        {
            Some(lease) => {
                lease.busy = true;
            }
            None => self.held.push(Lease {
                worker: worker.to_owned(),
                todo: todo.to_owned(),
                target: target.clone(),
                busy: true,
            }),
        }
        Ok(())
    }

    pub(super) fn settle(&mut self, worker: &str) {
        for lease in self.held.iter_mut().filter(|lease| lease.worker == worker) {
            lease.busy = false;
        }
    }

    pub(super) fn retain_slots(&mut self, holds: impl Fn(&str, &str) -> bool) {
        self.held
            .retain(|lease| lease.busy || holds(&lease.worker, &lease.todo));
    }

    /// Stop is in progress and not yet confirmed.
    pub(super) fn pin(&mut self, worker: &str) {
        for lease in self.held.iter_mut().filter(|lease| lease.worker == worker) {
            lease.busy = true;
        }
    }

    /// Only after the worker's driver is confirmed gone.
    pub(super) fn release(&mut self, worker: &str) {
        self.held.retain(|lease| lease.worker != worker);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn target(pid: i64, window: u32) -> Target {
        Target::of(&json!({"instance": {"pid": pid}, "window_id": window})).unwrap()
    }

    fn todos() -> Vec<String> {
        vec!["t1".into(), "t2".into(), "t3".into()]
    }

    #[test]
    fn one_window_one_todo() {
        let mut leases = Leases::default();
        let (live, todos) = (|_: &Target| true, todos());
        let take = |leases: &mut Leases, worker, todo, pid, window| {
            leases.acquire(worker, todo, &todos, &target(pid, window), live)
        };
        assert!(take(&mut leases, "a", "t1", 9, 1).is_ok());
        assert_eq!(take(&mut leases, "b", "t2", 9, 1), Err("a".into()));
        assert!(take(&mut leases, "b", "t2", 9, 2).is_ok());
        assert!(Target::of(&json!({"instance":{"pid":9}})).is_none());
        assert!(take(&mut leases, "a", "t1", 9, 1).is_ok());
    }

    #[test]
    fn a_pause_keeps_the_window_until_slot_departure() {
        use super::super::desk::Desk;
        use tokio::time::{Duration, Instant};
        let mut desk = Desk::default();
        let mut leases = Leases::default();
        let now = Instant::now();
        let win = target(9, 1);
        assert!(desk.take("a", "t1", now).is_ok());
        leases.acquire("a", "t1", &todos(), &win, |_| true).unwrap();
        leases.settle("a");
        let later = now + Duration::from_secs(35);
        leases.retain_slots(|worker, todo| desk.holds(worker, todo, later));
        assert!(!leases.reserve(&win));
        assert!(leases.acquire("b", "t2", &todos(), &win, |_| true).is_err());
        assert!(leases
            .acquire("b", "t2", &todos(), &target(9, 2), |_| true)
            .is_ok());
        desk.leave("a");
        leases.retain_slots(|worker, todo| desk.holds(worker, todo, later));
        assert!(leases.reserve(&win));
        assert!(leases.acquire("b", "t2", &todos(), &win, |_| true).is_err());
        leases.finish_close();
        assert!(leases.acquire("b", "t2", &todos(), &win, |_| true).is_ok());
    }

    #[test]
    fn busy_leases_never_lapse() {
        let mut leases = Leases::default();
        let todos = todos();
        let window = target(9, 1);
        assert!(leases.acquire("a", "t1", &todos, &window, |_| true).is_ok());
        assert!(leases.acquire("b", "t2", &[], &window, |_| false).is_err());
        leases.retain_slots(|_, _| false);
        assert!(leases
            .acquire("b", "t2", &todos, &window, |_| true)
            .is_err());
        leases.settle("a");
        assert!(leases
            .acquire("b", "t2", &todos, &window, |_| true)
            .is_err());
        leases.retain_slots(|_, _| false);
        assert!(leases.acquire("b", "t2", &todos, &window, |_| true).is_ok());
    }

    #[test]
    fn settled_leases_end_with_their_todo_window_or_idle() {
        let mut leases = Leases::default();
        let todos = todos();
        let window = target(9, 1);
        let hold = |leases: &mut Leases, worker, todo| {
            assert!(leases
                .acquire(worker, todo, &todos, &window, |_| true)
                .is_ok());
            leases.settle(worker);
        };
        hold(&mut leases, "a", "t1");
        assert!(leases
            .acquire("b", "t2", &["t2".into()], &window, |_| true)
            .is_ok());
        leases.settle("b");
        assert!(leases
            .acquire("c", "t3", &todos, &window, |_| false)
            .is_ok());
        leases.settle("c");
        leases.retain_slots(|_, _| false);
        assert!(leases.acquire("a", "t1", &todos, &window, |_| true).is_ok());
    }

    #[test]
    fn a_reused_worker_drops_its_previous_todos_leases() {
        let mut leases = Leases::default();
        let todos = todos();
        let window = target(9, 1);
        assert!(leases.acquire("a", "t1", &todos, &window, |_| true).is_ok());
        leases.settle("a");
        assert!(leases.acquire("a", "t2", &todos, &window, |_| true).is_ok());
        assert!(leases
            .acquire("b", "t1", &todos, &window, |_| true)
            .is_err());
    }
}

use std::{future::Future, io};
use tokio::signal::unix::{signal, SignalKind};

pub(crate) fn requested() -> io::Result<impl Future<Output = ()>> {
    let mut terminate = signal(SignalKind::terminate())?;
    Ok(async move {
        terminate.recv().await;
    })
}

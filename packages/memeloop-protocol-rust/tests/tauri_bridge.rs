use memeloop_protocol::{
    OrchestrationCommandBackend, OrchestrationErrorData, RemoteOrchestrationOperation,
    RemoteOrchestrationRequest, RemoteOrchestrationResponse, TauriOrchestrationBridge,
    REMOTE_ORCHESTRATION_PROTOCOL,
};
use serde_json::{Map, json};
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

#[derive(Default)]
struct FakeBackend {
    blocked: Mutex<Option<(mpsc::Sender<()>, mpsc::Receiver<()>)>>,
}

impl OrchestrationCommandBackend for FakeBackend {
    fn request(
        &self,
        request: RemoteOrchestrationRequest,
    ) -> Result<RemoteOrchestrationResponse, OrchestrationErrorData> {
        Ok(RemoteOrchestrationResponse {
            protocol: REMOTE_ORCHESTRATION_PROTOCOL.to_owned(),
            request_id: request.request_id,
            ok: true,
            result: Some(json!({ "operations": ["get", "watch"] })),
            error: None,
        })
    }

    fn watch(
        &self,
        request: RemoteOrchestrationRequest,
    ) -> Result<
        Box<dyn Iterator<Item = RemoteOrchestrationResponse> + Send>,
        OrchestrationErrorData,
    > {
        if request.request_id == "slow" {
            let (started, release) = self.blocked.lock().unwrap().take().unwrap();
            return Ok(Box::new(std::iter::from_fn(move || {
                started.send(()).unwrap();
                release.recv().unwrap();
                None
            })));
        }
        Ok(Box::new(
            vec![RemoteOrchestrationResponse {
                protocol: REMOTE_ORCHESTRATION_PROTOCOL.to_owned(),
                request_id: request.request_id,
                ok: true,
                result: Some(json!({
                    "type": "BOOKMARK",
                    "resourceVersion": "12"
                })),
                error: None,
            }]
            .into_iter(),
        ))
    }
}

fn request(
    request_id: &str,
    operation: RemoteOrchestrationOperation,
) -> RemoteOrchestrationRequest {
    RemoteOrchestrationRequest {
        protocol: REMOTE_ORCHESTRATION_PROTOCOL.to_owned(),
        request_id: request_id.to_owned(),
        operation,
        payload: Map::new(),
    }
}

#[test]
fn tauri_bridge_routes_requests_and_owns_watch_lifecycle() {
    let bridge = TauriOrchestrationBridge::new(FakeBackend::default());
    let response = bridge
        .request(request(
            "request-1",
            RemoteOrchestrationOperation::Capabilities,
        ))
        .unwrap();
    assert_eq!(response.request_id, "request-1");

    let opened = bridge
        .watch_open(request("watch-1", RemoteOrchestrationOperation::Watch))
        .unwrap();
    let event = bridge.watch_next(&opened.watch_id).unwrap();
    assert!(!event.done);
    assert_eq!(event.response.unwrap().request_id, "watch-1");
    assert!(bridge.watch_next(&opened.watch_id).unwrap().done);
    assert_eq!(
        bridge.watch_next(&opened.watch_id).unwrap_err().code,
        "NOT_FOUND"
    );

    let second = bridge
        .watch_open(request("watch-2", RemoteOrchestrationOperation::Watch))
        .unwrap();
    bridge.watch_close(&second.watch_id).unwrap();
    assert_eq!(
        bridge.watch_next(&second.watch_id).unwrap_err().code,
        "NOT_FOUND"
    );
}

#[test]
fn waiting_for_an_event_does_not_block_another_watch() {
    let (started, waiting) = mpsc::channel();
    let (release, blocked) = mpsc::channel();
    let bridge = Arc::new(TauriOrchestrationBridge::new(FakeBackend {
        blocked: Mutex::new(Some((started, blocked))),
    }));
    let open = |id| {
        bridge
            .watch_open(request(id, RemoteOrchestrationOperation::Watch))
            .unwrap()
            .watch_id
    };
    let slow = open("slow");
    let fast = open("fast");
    let reader = bridge.clone();
    let pending = std::thread::spawn(move || reader.watch_next(&slow).unwrap());
    waiting.recv_timeout(Duration::from_secs(5)).unwrap();
    let (send, receive) = mpsc::channel();
    let ready = std::thread::spawn(move || send.send(bridge.watch_next(&fast)).unwrap());
    let event = receive.recv_timeout(Duration::from_secs(5));
    release.send(()).unwrap();
    assert!(pending.join().unwrap().done);
    ready.join().unwrap();
    assert_eq!(event.unwrap().unwrap().response.unwrap().request_id, "fast");
}

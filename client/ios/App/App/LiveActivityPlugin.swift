import ActivityKit
import Capacitor
import Foundation

/// Lets the web app put the ride on the iPhone lock screen and in the Dynamic Island
/// (a Live Activity, iOS 16.2 and later). JavaScript side: registerPlugin("LiveActivity")
/// in src/native/platform.js, used by src/native/lockScreenNav.js.
///   show({ tripName, title, body, symbol, short, arrived }) -> { shown }
///       Starts the ride's Live Activity, or updates it if it is already up.
///   end({ dismissAfterSeconds?, title?, body?, symbol?, short?, arrived? })
///       Ends it. With a title, that is the last thing shown; with dismissAfterSeconds it stays
///       on the lock screen that long, otherwise it goes at once.
/// Does nothing (shown: false) before iOS 16.2 or when Live Activities are turned off.
@objc(LiveActivityPlugin)
public class LiveActivityPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "LiveActivityPlugin"
    public let jsName = "LiveActivity"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "show", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "end", returnType: CAPPluginReturnPromise),
    ]

    @objc func show(_ call: CAPPluginCall) {
        guard #available(iOS 16.2, *) else {
            call.resolve(["shown": false])
            return
        }
        let tripName = call.getString("tripName") ?? "NavNet ride"
        let state = LiveActivityPlugin.state(from: call)
        Task { @MainActor in
            let shown = RideLiveActivity.shared.show(tripName: tripName, state: state)
            call.resolve(["shown": shown])
        }
    }

    @objc func end(_ call: CAPPluginCall) {
        guard #available(iOS 16.2, *) else {
            call.resolve()
            return
        }
        let last = call.getString("title") == nil ? nil : LiveActivityPlugin.state(from: call)
        let dismissAfter = call.getDouble("dismissAfterSeconds")
        Task { @MainActor in
            RideLiveActivity.shared.end(last: last, dismissAfter: dismissAfter)
            call.resolve()
        }
    }

    @available(iOS 16.1, *)
    private static func state(from call: CAPPluginCall) -> NavActivityAttributes.ContentState {
        NavActivityAttributes.ContentState(
            title: call.getString("title") ?? "",
            body: call.getString("body") ?? "",
            symbol: call.getString("symbol") ?? "arrow.up",
            short: call.getString("short") ?? "",
            arrived: call.getBool("arrived") ?? false
        )
    }
}

/// The Live Activity of the ride in progress. Everything runs on the main actor without
/// waiting in between, so calls can't overtake each other.
@available(iOS 16.2, *)
@MainActor
final class RideLiveActivity {
    static let shared = RideLiveActivity()

    private var activity: Activity<NavActivityAttributes>?
    /// The rider swiped it off the lock screen: don't bring it back until this ride ends.
    private var dismissedByRider = false

    /// If updates stop (the app was closed, the phone is out of signal and battery), the lock
    /// screen says so after this long.
    private static let staleAfter: TimeInterval = 120

    func show(tripName: String, state: NavActivityAttributes.ContentState) -> Bool {
        if dismissedByRider { return false }
        if let current = activity {
            switch current.activityState {
            case .dismissed, .ended:
                // NavNet only ends it through end(), which forgets it, so the rider did this.
                activity = nil
                dismissedByRider = true
                return false
            default:
                let next = content(state)
                Task { await current.update(next) }
                return true
            }
        }
        guard ActivityAuthorizationInfo().areActivitiesEnabled else { return false }
        // One ride at a time: clear what's left from an earlier ride, e.g. if the app was closed.
        for old in Activity<NavActivityAttributes>.activities {
            Task { await old.end(nil, dismissalPolicy: .immediate) }
        }
        do {
            // Only works while the app is on screen; if it isn't, the next update tries again.
            activity = try Activity.request(
                attributes: NavActivityAttributes(tripName: tripName),
                content: content(state),
                pushType: nil
            )
            return true
        } catch {
            return false
        }
    }

    func end(last: NavActivityAttributes.ContentState?, dismissAfter seconds: Double?) {
        dismissedByRider = false
        guard let current = activity else { return }
        activity = nil
        let policy: ActivityUIDismissalPolicy
        if let seconds, seconds > 0 {
            policy = .after(Date().addingTimeInterval(seconds))
        } else {
            policy = .immediate
        }
        let lastContent = last.map { content($0) }
        Task { await current.end(lastContent, dismissalPolicy: policy) }
    }

    private func content(_ state: NavActivityAttributes.ContentState) -> ActivityContent<NavActivityAttributes.ContentState> {
        ActivityContent(state: state, staleDate: state.arrived ? nil : Date().addingTimeInterval(Self.staleAfter))
    }
}

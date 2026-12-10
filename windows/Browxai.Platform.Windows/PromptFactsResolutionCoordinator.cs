#nullable enable

using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using Browxai.Core;

namespace Browxai.Platform.Windows;

/// <summary>
/// Bounded fail-closed coordinator for async desktop app-facts resolution and
/// disconnect/stop cleanup around <see cref="OperatorPromptFlow"/> (RFC 0028 W2d security item 6).
///
/// Invariants:
/// - Bounds app-facts resolution strictly to <see cref="DefaultFactsTimeout"/> (5,000 ms).
/// - On timeout, cancellation, or ANY exception thrown by the resolver, fails closed by
///   dismissing the active prompt (releasing the cooldown lease) and returning an explicit
///   <see cref="OperatorDecision.Deny"/> refusal (never falls through to <c>FactsResolved</c>).
/// - On daemon stop or operator pipe disconnect, dismisses any active prompt BEFORE unbinding
///   so cooldown leases never leak.
/// </summary>
public static class PromptFactsResolutionCoordinator
{
    public static readonly TimeSpan DefaultFactsTimeout = TimeSpan.FromSeconds(5);

    /// <summary>
    /// Resolve desktop app facts within <paramref name="timeout"/> (default 5,000 ms) and apply
    /// the result to <paramref name="flow"/>. Any timeout or exception fails closed to Deny and
    /// releases the prompt flow's cooldown lease.
    /// </summary>
    public static async Task<IReadOnlyList<PromptUIEffect>> ResolveWithTimeoutAsync(
        OperatorPromptFlow flow,
        string requestId,
        string appIdentity,
        Func<string, CancellationToken, Task<DesktopAppFacts>> resolver,
        TimeSpan? timeout = null,
        CancellationToken externalCt = default,
        Func<Func<IReadOnlyList<PromptUIEffect>>, Task<IReadOnlyList<PromptUIEffect>>>? dispatchFlowTransition = null)
    {
        ArgumentNullException.ThrowIfNull(flow);
        ArgumentNullException.ThrowIfNull(requestId);
        ArgumentNullException.ThrowIfNull(appIdentity);
        ArgumentNullException.ThrowIfNull(resolver);

        Task<IReadOnlyList<PromptUIEffect>> ApplyTransitionAsync(Func<IReadOnlyList<PromptUIEffect>> transition) =>
            dispatchFlowTransition is not null
                ? dispatchFlowTransition(transition)
                : Task.FromResult(transition());

        var limit = timeout ?? DefaultFactsTimeout;
        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(externalCt);
        timeoutCts.CancelAfter(limit);

        try
        {
            var resolveTask = resolver(appIdentity, timeoutCts.Token);
            var facts = await resolveTask.WaitAsync(limit, externalCt).ConfigureAwait(false);
            if (externalCt.IsCancellationRequested)
            {
                return [];
            }
            return await ApplyTransitionAsync(() =>
                externalCt.IsCancellationRequested
                    ? []
                    : flow.FactsResolved(requestId, facts)).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (externalCt.IsCancellationRequested)
        {
            // Caller explicitly cancelled (e.g. daemon dismissed or shutting down); do not double-answer.
            return [];
        }
        catch
        {
            // Timeout or resolver exception: fail closed, dismiss from flow (releases cooldown lease), and Deny!
            return await ApplyTransitionAsync(() =>
            {
                if (externalCt.IsCancellationRequested)
                {
                    return [];
                }
                var effects = new List<PromptUIEffect>(flow.Dismissed(requestId, OperatorAbandonCause.ServerTimeout));
                effects.Add(PromptUIEffect.FromAnswer(requestId, new OperatorUIAnswer(OperatorDecision.Deny)));
                return effects;
            }).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// Dismiss any active prompt cleanly on daemon stop or operator pipe disconnect so the
    /// cooldown lease is always released before unbinding the server.
    /// </summary>
    public static IReadOnlyList<PromptUIEffect> DismissActiveOnDisconnect(OperatorPromptFlow flow)
    {
        ArgumentNullException.ThrowIfNull(flow);
        var activeId = flow.ActiveRequestId;
        if (string.IsNullOrEmpty(activeId))
        {
            return [];
        }
        return flow.Dismissed(activeId, OperatorAbandonCause.Disconnected);
    }
}

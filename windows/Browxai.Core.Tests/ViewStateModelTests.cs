using Browxai.Core;
using Xunit;

namespace Browxai.Core.Tests;

public sealed class ViewStateModelTests
{
    [Fact]
    public void Render_While_Busy_Requests_A_Rebuild_Once_The_Outermost_Operation_Ends()
    {
        var gate = new BusyRenderGate();
        gate.Enter();
        gate.Enter();
        gate.NoteRender();

        Assert.False(gate.Exit());
        Assert.True(gate.IsBusy);
        Assert.True(gate.Exit());
        Assert.False(gate.IsBusy);
    }

    [Fact]
    public void Idle_Render_And_Unrendered_Operation_Request_No_Rebuild()
    {
        var gate = new BusyRenderGate();
        gate.NoteRender();
        gate.Enter();

        Assert.False(gate.Exit());
        Assert.False(gate.Exit());
        Assert.False(gate.IsBusy);
    }

    [Theory]
    [InlineData(true, true, null, null, true)]
    [InlineData(true, false, "9222", "", true)]
    [InlineData(true, false, "", "9222", true)]
    [InlineData(true, false, "9222", "9222", false)]
    [InlineData(true, false, "9222", null, false)]
    [InlineData(false, true, "9222", "", false)]
    public void Apply_Enables_For_Staged_Or_Typed_Edits(
        bool canMutate, bool hasPending, string? focusedText, string? textAtFocus, bool expected) =>
        Assert.Equal(expected, SettingsDraftModel.CanApply(canMutate, hasPending, focusedText, textAtFocus));

    [Theory]
    [InlineData(true, true, null, null, true)]
    [InlineData(false, true, null, null, true)]
    [InlineData(true, false, "9222", "", true)]
    [InlineData(true, false, "9222", "9222", false)]
    [InlineData(true, false, "9222", null, false)]
    [InlineData(false, false, "9222", "", false)]
    public void Close_Asks_For_Staged_Or_Typed_Edits(
        bool canMutate, bool hasPending, string? focusedText, string? textAtFocus, bool expected) =>
        Assert.Equal(expected, SettingsDraftModel.HasUnsaved(canMutate, hasPending, focusedText, textAtFocus));

    [Theory]
    [InlineData("10", "10", "20", "20")]
    [InlineData("15", "10", "10", "15")]
    [InlineData("15", "10", "15", "15")]
    [InlineData("", "", "20", "20")]
    public void Draft_Rebind_Keeps_Unsaved_Text(string current, string lastBound, string saved, string expected) =>
        Assert.Equal(expected, DraftTextModel.Rebind(current, lastBound, saved));
}

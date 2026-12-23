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
    [InlineData("10", "10", "20", "20")]
    [InlineData("15", "10", "10", "15")]
    [InlineData("15", "10", "15", "15")]
    [InlineData("", "", "20", "20")]
    public void Draft_Rebind_Keeps_Unsaved_Text(string current, string lastBound, string saved, string expected) =>
        Assert.Equal(expected, DraftTextModel.Rebind(current, lastBound, saved));
}

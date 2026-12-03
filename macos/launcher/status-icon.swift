// Menu bar template icon for Browxai.app, drawn from the fixed geometry of
// brand/browxai-mark-black.svg (viewBox 96): two stroked arcs plus one filled quad.
//
// No SVG renderer and no bundled image asset. The image is drawn lazily by an
// NSImage drawing handler, so AppKit re-renders it at the right backing scale
// (1x and 2x) and tints it for light and dark menu bars (`isTemplate = true`).

import AppKit
import Foundation

/// One quarter-ish circular arc in SVG user space (y grows downwards), as in the mark's `A` commands.
struct MarkArc: Equatable {
    let from: CGPoint
    let to: CGPoint
    let radius: CGFloat
}

enum BrowxaiMarkGeometry {
    static let viewBoxSize: CGFloat = 96
    static let strokeWidth: CGFloat = 8
    static let arcs: [MarkArc] = [
        MarkArc(from: CGPoint(x: 15.2, y: 56.8), to: CGPoint(x: 56.8, y: 15.2), radius: 34),
        MarkArc(from: CGPoint(x: 80.8, y: 39.2), to: CGPoint(x: 39.2, y: 80.8), radius: 34),
    ]
    static let quad: [CGPoint] = [
        CGPoint(x: 31, y: 64), CGPoint(x: 34.4, y: 39.4),
        CGPoint(x: 67.8, y: 27.2), CGPoint(x: 55.6, y: 60.6),
    ]
    /// Ink bounds including the stroke, used to crop the padding so the mark fills the icon square.
    static let contentOrigin: CGFloat = 10
    static let contentSize: CGFloat = 76

    /// Center of the small arc drawn with SVG flags `large-arc=0 sweep=1` (clockwise on screen).
    static func center(of arc: MarkArc) -> CGPoint {
        let dx = arc.to.x - arc.from.x
        let dy = arc.to.y - arc.from.y
        let chord = (dx * dx + dy * dy).squareRoot()
        let mid = CGPoint(x: (arc.from.x + arc.to.x) / 2, y: (arc.from.y + arc.to.y) / 2)
        let h = max(0, arc.radius * arc.radius - (chord / 2) * (chord / 2)).squareRoot()
        // Sweep 1 (increasing angle in y-down space) puts the center on the right of the from to to direction.
        let nx = -dy / chord
        let ny = dx / chord
        return CGPoint(x: mid.x + nx * h, y: mid.y + ny * h)
    }

    /// Cubic Bezier control points approximating the arc (one segment per arc, accurate enough for the mark's 120 degree arcs at menu bar size).
    static func bezier(of arc: MarkArc) -> (c1: CGPoint, c2: CGPoint) {
        let c = center(of: arc)
        let a0 = atan2(arc.from.y - c.y, arc.from.x - c.x)
        var a1 = atan2(arc.to.y - c.y, arc.to.x - c.x)
        if a1 < a0 { a1 += 2 * .pi }
        let k = 4.0 / 3.0 * tan((a1 - a0) / 4) * arc.radius
        return (
            CGPoint(x: arc.from.x - sin(a0) * k, y: arc.from.y + cos(a0) * k),
            CGPoint(x: arc.to.x + sin(a1) * k, y: arc.to.y - cos(a1) * k)
        )
    }
}

/// Template image of the Browxai mark at `pointSize` x `pointSize` points.
func makeBrowxaiMarkTemplateImage(pointSize: CGFloat = 18) -> NSImage {
    let image = NSImage(size: NSSize(width: pointSize, height: pointSize), flipped: true) { _ in
        let scale = pointSize / BrowxaiMarkGeometry.contentSize
        let origin = BrowxaiMarkGeometry.contentOrigin
        func map(_ p: CGPoint) -> NSPoint {
            NSPoint(x: (p.x - origin) * scale, y: (p.y - origin) * scale)
        }
        NSColor.black.setStroke()
        NSColor.black.setFill()

        for arc in BrowxaiMarkGeometry.arcs {
            let (c1, c2) = BrowxaiMarkGeometry.bezier(of: arc)
            let path = NSBezierPath()
            path.move(to: map(arc.from))
            path.curve(to: map(arc.to), controlPoint1: map(c1), controlPoint2: map(c2))
            path.lineWidth = BrowxaiMarkGeometry.strokeWidth * scale
            path.lineCapStyle = .round
            path.stroke()
        }

        let quad = NSBezierPath()
        quad.move(to: map(BrowxaiMarkGeometry.quad[0]))
        for p in BrowxaiMarkGeometry.quad.dropFirst() { quad.line(to: map(p)) }
        quad.close()
        quad.fill()
        return true
    }
    image.isTemplate = true
    image.accessibilityDescription = "Browxai"
    return image
}

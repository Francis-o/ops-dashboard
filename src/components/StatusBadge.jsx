const COLORS = { up: '#1a7f37', degraded: '#9a6700', down: '#cf222e' };

export default function StatusBadge({ status }) {
  return (
    <span className="badge" style={{ background: COLORS[status] ?? '#57606a' }}>
      {status}
    </span>
  );
}

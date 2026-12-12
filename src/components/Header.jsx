export default function Header({ env, source }) {
  return (
    <header className="header">
      <h1>Ops Dashboard</h1>
      <span className="env-tag">build env: {env}</span>
      {source && <span className="env-tag" data-testid="api-env">api env: {source}</span>}
    </header>
  );
}

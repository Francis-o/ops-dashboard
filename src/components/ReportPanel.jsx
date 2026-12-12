import StatusBadge from './statusBadge';

export default function ReportPanel({ services }) {
  const down = services.filter((s) => s.status !== 'up');
  return (
    <section className="report">
      <h2>Incidents</h2>
      {down.length === 0 ? (
        <p>All services healthy.</p>
      ) : (
        <ul>
          {down.map((s) => (
            <li key={s.id}>
              {s.name} <StatusBadge status={s.status} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

import StatusBadge from './StatusBadge';

export default function ServiceCard({ service }) {
  return (
    <article className="card">
      <h2>{service.name}</h2>
      <StatusBadge status={service.status} />
      <p>p95 latency: {service.p95Ms} ms</p>
    </article>
  );
}

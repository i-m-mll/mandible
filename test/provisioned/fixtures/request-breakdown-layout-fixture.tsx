import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { RequestChangeBreakdown } from '../../../ui/src/views/RequestChangeBreakdown';
import { requestBreakdownFixture } from '../../helpers/request-breakdown-fixture';

const report = requestBreakdownFixture();
report.files.forEach((file, index) => { if (index % 2) file.language = 'JavaScript'; });
const requestId = `browser-breakdown-${window.innerWidth}`;
flushSync(() => createRoot(document.getElementById('root')!).render(<section className="request-detail-pane">
    <main className="request-detail__body" id="outer-review">
      <RequestChangeBreakdown requestId={requestId} report={report} />
      <div className="additional-context">Additional request context</div>
    </main>
  </section>));

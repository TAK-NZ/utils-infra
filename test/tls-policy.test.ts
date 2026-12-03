/**
 * TLS policy of the load balancer listeners.
 *
 * A listener created without `sslPolicy` gets `ELBSecurityPolicy-2016-08`, which still allows TLS 1.0 and 1.1 and CBC
 * suites. Every HTTPS and TLS listener of the stack must name a policy that allows TLS 1.2 (restricted suites) and 1.3 only.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { UtilsInfraStack } from '../lib/utils-infra-stack';
import { createTestApp, mockCloudFormationImports } from './utils';
const TLS_POLICY = 'ELBSecurityPolicy-TLS13-1-2-Res-PQ-2025-09';
describe.each(['dev-test', 'prod'] as const)('listener TLS policy (%s)', (environment) => {
  const app: cdk.App = createTestApp();
  mockCloudFormationImports(app);
  const stack = new UtilsInfraStack(app, `TlsPolicy${environment}`, {
    environment,
    envConfig: app.node.tryGetContext(environment),
    env: { account: '123456789012', region: 'ap-southeast-2' }
  });
  const listeners = Object.entries(Template.fromStack(stack).findResources('AWS::ElasticLoadBalancingV2::Listener'))
    .filter(([, resource]) => ['HTTPS', 'TLS'].includes((resource as { Properties: { Protocol: string } }).Properties.Protocol));
  test('the stack has its HTTPS listener', () => {
    expect(listeners).toHaveLength(1);
  });
  test.each(listeners.map(([id]) => [id]))('%s names the TLS 1.2 and 1.3 policy with hybrid post-quantum key exchange', (id) => {
    const resource = listeners.find(([listenerId]) => listenerId === id)?.[1] as { Properties: { SslPolicy?: string } };
    expect(resource.Properties.SslPolicy).toBe(TLS_POLICY);
  });
});
